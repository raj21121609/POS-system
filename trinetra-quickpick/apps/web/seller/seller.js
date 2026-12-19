// Seller workspace: live orders, POS walk-ins, pickup verification, slots, inventory, menu, reports, settings.
import { api, rupees, timeFmt, windowFmt, dayFmt, todayKey, el, toast, uid, statusPill, vegMark, connectSocket, session, loginScreen, LOGO_SVG } from '/assets/shared/api.js';
import { sound, soundButton, everySlot, showAlarm } from '/assets/shared/sound.js';

const root = document.getElementById('app');
let me, token, tz = 'Asia/Kolkata';
let current = 'orders';
let sock;
const can = (p) => me?.permissions.includes(p);
const call = (path, opts = {}) => api(path, { ...opts, token }).catch((e) => {
  if (e.status === 401) { session.clear(); boot(); }
  throw e;
});
const ask = (q, min = 3) => { const r = prompt(q); if (r === null) return null; if (r.trim().length < min) { toast('A reason is required', 'bad'); return null; } return r.trim(); };

boot();
async function boot() {
  token = session.get()?.token;
  if (!token) return loginScreen(root, { title: 'Seller sign in', subtitle: 'Owner, manager or cashier account.', onDone: boot });
  try { me = await call('/auth/me'); } catch { return; }
  if (!me.tenant) { root.replaceChildren(el('div', { class: 'card narrow' }, el('p', {}, 'This account is not linked to a store.'), el('button', { class: 'btn', onclick: logout }, 'Sign out'))); return; }
  tz = me.branch.timezone;
  shell();
}
async function logout() { await api('/auth/logout', { method: 'POST', token }).catch(() => {}); session.clear(); sock?.close(); boot(); }

const TABS = [
  ['orders', 'Live orders', 'orders.view'], ['pos', 'New order', 'orders.create'], ['pickup', 'Pickup', 'pickup.collect'],
  ['slots', 'Slots', 'orders.view'], ['inventory', 'Inventory', 'inventory.view'], ['menu', 'Menu', 'catalog.availability'],
  ['reports', 'Reports', 'reports.view'], ['settings', 'Settings', 'orders.view'],
];

let page, connEl, refreshTimer, connUp = null;
const paintConn = () => { connEl.className = `conn ${connUp === null ? '' : connUp ? 'on' : 'off'}`; connEl.textContent = connUp === null ? 'connecting' : connUp ? 'live' : 'reconnecting…'; };
function shell() {
  connEl = el('span', { class: 'conn' });
  paintConn();
  const tabs = el('nav', { class: 'tabs', role: 'tablist' }, TABS.filter(([, , p]) => can(p)).map(([id, label]) =>
    el('button', { class: 'tab', role: 'tab', 'aria-selected': String(current === id), onclick: () => { current = id; shell(); } }, label)));
  page = el('main', { class: 'page' });
  root.replaceChildren(
    el('header', { class: 'topbar' }, el('span', { class: 'logo', html: LOGO_SVG }), el('span', { class: 'brand' }, me.tenant.name, el('small', {}, me.role)),
      el('span', { class: 'grow' }), soundBtn ??= soundButton(), connEl, el('span', { class: 'small' }, me.name), el('button', { class: 'btn', onclick: logout }, 'Sign out')),
    tabs, page);
  render();
  startSlotAlarm();
  if (!sock) connectSocket({ token }, {
    onStatus: (up) => { connUp = up; paintConn(); if (up) scheduleRefresh(); },
    onEvent: (e) => {
      if (e.type === 'payment.confirmed') { sound.chime(); toast(`New order accepted · #${e.orderNumber} (paid)`, 'ok'); }
      if (e.type === 'inventory.low') toast(`Low stock: ${e.name} (${e.available} ${e.unit} left)`, 'bad');
      document.dispatchEvent(new CustomEvent('qp-event', { detail: e }));
      if (['orders', 'slots', 'inventory'].includes(current)) scheduleRefresh();
    },
  }).then((s) => (sock = s)).catch(() => { connUp = false; paintConn(); });
}
function scheduleRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(render, 300); }

// ── Pickup-slot alarm: at every slot boundary (every 15 min by default) ring + show what is due ──
let soundBtn = null, alarmStarted = false;
async function startSlotAlarm() {
  if (alarmStarted || !can('orders.view')) return;
  alarmStarted = true;
  const minutes = (await call('/seller/settings').catch(() => null))?.settings?.slotMinutes ?? 15;
  everySlot(minutes, tz, async (at) => {
    const { orders } = await call(`/seller/orders?date=${todayKey(tz)}`).catch(() => ({ orders: [] }));
    const due = orders.filter((o) => Math.abs(new Date(o.pickupStart).getTime() - at.getTime()) < 60_000 && ['confirmed', 'preparing', 'ready'].includes(o.status));
    const late = orders.filter((o) => ['confirmed', 'preparing'].includes(o.status) && new Date(o.pickupStart).getTime() < at.getTime() - 60_000);
    const n = (s) => due.filter((o) => o.status === s).length;
    showAlarm(`⏰ ${timeFmt(at, tz)} pickup slot is starting`, [
      due.length ? `${due.length} order${due.length === 1 ? '' : 's'} due now: ${n('ready')} ready · ${n('preparing')} cooking · ${n('confirmed')} not started` : 'No orders in this slot.',
      late.length ? `⚠ ${late.length} earlier order${late.length === 1 ? ' is' : 's are'} still not ready: ${late.map((o) => `#${o.orderNumber}`).join(', ')}` : '',
    ].filter(Boolean));
  });
}

async function render() {
  const fn = { orders: ordersTab, pos: posTab, pickup: pickupTab, slots: slotsTab, inventory: inventoryTab, menu: menuTab, reports: reportsTab, settings: settingsTab }[current];
  try { await fn(); } catch (e) { page.replaceChildren(el('div', { class: 'banner bad' }, e.message)); }
}

// ═════════════ Live orders ═════════════
let ordersDate = null;
async function ordersTab() {
  const date = ordersDate ?? todayKey(tz);
  const [{ orders }, dash, offerData] = await Promise.all([call(`/seller/orders?date=${date}`), call('/seller/dashboard'), call('/seller/offers')]);
  if (current !== 'orders') return;
  offerDefaults = offerData.defaults;
  const cols = [['pending_payment', 'Awaiting payment'], ['confirmed', 'Paid · queued'], ['preparing', 'Preparing'], ['ready', 'Ready']];
  const done = orders.filter((o) => !cols.some(([s]) => s === o.status));
  const now = Date.now();
  page.replaceChildren(
    el('div', { class: 'spread', style: 'margin-bottom:.8rem' },
      el('div', { class: 'row wrap' },
        dash.store.acceptingOrders ? el('span', { class: 'pill ok' }, '● Taking orders') : el('span', { class: 'pill bad' }, '● Ordering paused'),
        dash.store.openNow ? el('span', { class: 'pill info' }, 'Open now') : el('span', { class: 'pill neutral' }, 'Outside hours'),
        dash.lowStock.length ? el('span', { class: 'pill bad' }, `⚠ Low stock: ${dash.lowStock.map((l) => l.name).join(', ')}`) : null),
      el('label', { class: 'row small' }, 'Date', el('input', { type: 'date', value: date, onchange: (e) => { ordersDate = e.target.value; render(); } }))),
    el('div', { class: 'board' }, cols.map(([s, label]) => {
      const list = orders.filter((o) => o.status === s);
      return el('section', { class: 'col', 'aria-label': label }, el('h2', {}, label, el('span', { class: 'count' }, list.length)),
        list.length ? list.map((o) => orderCard(o, now)) : el('p', { class: 'muted small', style: 'padding:.4rem' }, 'None'));
    })),
    noShowPanel(orders, offerData.offers),
    el('h2', { style: 'margin-top:1.4rem' }, 'Completed & exceptions'),
    done.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['#', 'Customer', 'Pickup', 'Status', 'Payment', 'Total', ''].map((h) => el('th', {}, h)))),
      el('tbody', {}, done.map((o) => el('tr', {},
        el('td', {}, `#${o.orderNumber}`), el('td', {}, o.customerName), el('td', {}, windowFmt(o.pickupStart, o.pickupEnd, tz)),
        el('td', {}, statusPill(o.status)), el('td', {}, o.refundStatus ? `refund ${o.refundStatus}` : o.paymentStatus ?? '—'), el('td', { class: 'num' }, rupees(o.totalPaise)),
        el('td', {}, el('button', { class: 'btn sm', onclick: () => orderDetail(o.id) }, 'Details'))))))) : el('p', { class: 'muted' }, 'Nothing yet today.'));
}

// ── No-shows → "Ready now" discounted offers (seller decides; other customers choose to buy) ──
let offerDefaults = { discountPct: 30, minutes: 60 };
const itemsText = (items) => items.map((i) => `${i.qty} × ${i.name}${i.variant ? ` (${i.variant})` : ''}`).join(', ');
async function offerNoShow(orderId, orderNumber) {
  const v = prompt(`Sell order #${orderNumber} to other customers.\nDiscount % (0-90):`, String(offerDefaults.discountPct));
  if (v === null) return false;
  const pct = Number(v);
  if (!Number.isInteger(pct) || pct < 0 || pct > 90) { toast('Enter a whole number from 0 to 90', 'bad'); return false; }
  const m = prompt('Keep the offer up for how many minutes? (10-720)', String(offerDefaults.minutes));
  if (m === null) return false;
  const o = await call(`/seller/orders/${orderId}/offer`, { method: 'POST', body: { discountPct: pct, minutes: Number(m) } });
  toast(`#${orderNumber} is now on the store page for ${rupees(o.pricePaise)} (${pct}% off)`, 'ok');
  return true;
}
async function sellAtCounter(offer, num) {
  const name = prompt(`Sell #${num} (${itemsText(offer.items)}) for ${rupees(offer.pricePaise)}.\nCustomer name (optional):`, 'Walk-in');
  if (name === null) return;
  try {
    const r = await call(`/seller/offers/${offer.id}/sell`, { method: 'POST', headers: { 'idempotency-key': uid() }, body: { customer: { name: name.trim() || 'Walk-in' } } });
    showPayQr(r);
    render();
  } catch (e) { toast(e.message, 'bad'); render(); }
}
// Deals = discounted not-collected orders (auto-offered by the no-show job, or offered by staff).
function noShowPanel(orders, offers) {
  const bySource = new Map(offers.filter((o) => ['available', 'held', 'sold'].includes(o.status)).map((o) => [o.sourceOrderId, o]));
  const noShows = orders.filter((o) => o.status === 'no_show');
  const extra = offers.filter((o) => !noShows.some((n) => n.id === o.sourceOrderId) && ['available', 'held'].includes(o.status));
  if (!noShows.length && !extra.length) return el('section', { class: 'card', style: 'margin-top:1.4rem' },
    el('h2', {}, '🔥 Not collected · discounted deals'),
    el('p', { class: 'small muted' }, 'Nothing right now. When a pre-order is not collected in time, it appears here and on the customer store page at a discount. You can also sell it to someone at the counter from here.'));
  const row = (num, items, total, offer, sourceId) => {
    let state, btn = null;
    if (!offer) {
      state = el('span', { class: 'pill neutral' }, 'Not offered');
      if (can('noshow.override')) btn = el('button', { class: 'btn sm primary', onclick: async () => { try { if (await offerNoShow(sourceId, num)) render(); } catch (e) { toast(e.message, 'bad'); } } }, `Sell at discount…`);
    } else if (offer.status === 'available') {
      state = el('span', { class: 'pill info' }, `On sale ${rupees(offer.pricePaise)} (${offer.discountPct}% off) · until ${timeFmt(offer.expiresAt, tz)}`);
      btn = el('div', { class: 'row wrap' },
        can('orders.create') ? el('button', { class: 'btn sm primary', onclick: () => sellAtCounter(offer, num) }, 'Sell at counter') : null,
        can('noshow.override') ? el('button', { class: 'btn sm', onclick: async () => { try { await call(`/seller/offers/${offer.id}/withdraw`, { method: 'POST' }); toast('Offer removed'); render(); } catch (e) { toast(e.message, 'bad'); } } }, 'Remove offer') : null);
    } else if (offer.status === 'held') state = el('span', { class: 'pill warn' }, 'A customer is paying…');
    else state = el('span', { class: 'pill ok' }, `Sold for ${rupees(offer.pricePaise)} → order #${offer.soldNumber}${offer.buyerName ? ` (${offer.buyerName})` : ''}`);
    return el('tr', {}, el('td', {}, `#${num}`), el('td', {}, items), el('td', { class: 'num' }, rupees(total)), el('td', {}, state), el('td', {}, btn));
  };
  return el('section', { class: 'card', style: 'margin-top:1.4rem' },
    el('h2', {}, '🔥 Not collected · discounted deals'),
    el('p', { class: 'small muted' }, 'Pre-orders the customer did not collect in time. They go on the store page at a discount automatically (no refund to the original customer, as per the terms). Customers can grab them online, or sell one to someone at the counter with "Sell at counter". Buyers get a pickup QR/OTP and the order is Ready straight away.'),
    el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['#', 'Items', 'Paid', 'Offer', ''].map((h) => el('th', {}, h)))),
      el('tbody', {},
        noShows.map((o) => row(o.orderNumber, itemsText(o.items), o.totalPaise, bySource.get(o.id), o.id)),
        extra.map((of) => row(of.sourceNumber, itemsText(of.items), of.originalPaise, of, of.sourceOrderId))))));
}

function orderCard(o, now) {
  const late = ['confirmed', 'preparing'].includes(o.status) && new Date(o.pickupStart).getTime() < now;
  const actions = [];
  if (can('kitchen.update') && o.status === 'confirmed') actions.push(el('button', { class: 'btn sm', onclick: (e) => { e.stopPropagation(); setStatus(o, 'preparing'); } }, '🔥 Start'));
  if (can('kitchen.update') && ['confirmed', 'preparing'].includes(o.status)) actions.push(el('button', { class: 'btn sm ok', onclick: (e) => { e.stopPropagation(); setStatus(o, 'ready'); } }, '🛎 Ready'));
  return el('article', { class: `ocard ${late ? 'late' : ''}`, tabindex: 0, onclick: () => orderDetail(o.id), onkeydown: (e) => e.key === 'Enter' && orderDetail(o.id) },
    el('div', { class: 'spread' }, el('span', { class: 'no' }, `#${o.orderNumber}`), el('span', { class: 'small muted' }, { online: '📱 Online', walkin_self: '📍 Stall QR', walkin_pos: '🧾 POS' }[o.channel])),
    el('div', { class: 'small' }, el('strong', {}, o.customerName), ' · ', o.customerPhone),
    el('div', { class: 'small' }, '🕒 ', windowFmt(o.pickupStart, o.pickupEnd, tz), late ? el('strong', { style: 'color:var(--bad)' }, ' · LATE') : ''),
    el('ul', {}, o.items.map((i) => el('li', {}, `${i.qty} × ${i.name}${i.variant ? ` (${i.variant})` : ''}${i.addons.length ? ` + ${i.addons.join(', ')}` : ''}`))),
    o.notes ? el('div', { class: 'small banner info' }, `📝 ${o.notes}`) : null,
    el('div', { class: 'spread' }, el('strong', {}, rupees(o.totalPaise)), actions.length ? el('div', { class: 'actions' }, actions) : null));
}

async function setStatus(o, status) {
  try { await call(`/seller/orders/${o.id}/status`, { method: 'PATCH', body: { status } }); toast(`#${o.orderNumber} → ${status}`); render(); }
  catch (e) { toast(e.message, 'bad'); render(); }
}

async function orderDetail(id) {
  const d = await call(`/seller/orders/${id}`).catch((e) => toast(e.message, 'bad'));
  if (!d) return;
  const o = d.order;
  const body = el('div', { class: 'sheet-body stack' });
  const dlg = el('dialog', { class: 'center' }, body);
  const act = (label, fn, cls = '') => el('button', { class: `btn sm ${cls}`, onclick: async () => { try { await fn(); dlg.close(); render(); } catch (e) { toast(e.message, 'bad'); } } }, label);
  const actions = [];
  if (can('orders.cancel') && ['pending_payment', 'confirmed', 'preparing', 'ready'].includes(o.status))
    actions.push(act('Cancel order', async () => { const r = ask('Reason for cancelling (a refund is created automatically for paid orders):'); if (r) { const x = await call(`/seller/orders/${id}/status`, { method: 'PATCH', body: { status: 'cancelled', reason: r } }); toast(x.refund ? `Cancelled · refund ${rupees(x.refund.amountPaise)} ${x.refund.status}` : 'Cancelled'); } }, 'danger'));
  if (can('orders.reject') && ['confirmed', 'preparing'].includes(o.status))
    actions.push(act('Reject (sold out / can’t make)', async () => {
      const r = ask('Why are you rejecting this order? The customer gets an automatic full refund.\n(e.g. Item sold out, Kitchen too busy)');
      if (!r) return;
      const menu = await call('/seller/products');
      const names = [...new Set((o.items ?? []).map((i) => i.name))];
      const soldOutProductIds = menu.products.filter((p) => names.includes(p.name) && p.available && confirm(`Also mark “${p.name}” as SOLD OUT?`)).map((p) => p.id);
      const x = await call(`/seller/orders/${id}/reject`, { method: 'POST', body: { reason: r, soldOutProductIds } });
      toast(`#${o.orderNumber} rejected${x.refund ? ` · refund ${rupees(x.refund.amountPaise)} started` : ''}${x.soldOut.length ? ` · sold out: ${x.soldOut.join(', ')}` : ''}`, 'ok');
    }, 'danger'));
  if (can('noshow.override') && o.status === 'no_show') {
    actions.push(el('button', { class: 'btn sm primary', onclick: async () => { try { if (await offerNoShow(id, o.orderNumber)) { dlg.close(); render(); } } catch (e) { toast(e.message, 'bad'); } } }, 'Sell to others at discount…'));
    actions.push(act('Restore to ready', async () => { const r = ask('Reason for overriding the no-show:'); if (r) await call(`/seller/orders/${id}/no-show-override`, { method: 'POST', body: { action: 'restore', reason: r } }); }));
    actions.push(act('Mark collected', async () => { const r = ask('Reason (e.g. handed over without scanning):'); if (r) await call(`/seller/orders/${id}/no-show-override`, { method: 'POST', body: { action: 'collected', reason: r } }); }));
  }
  if (can('pickup.reissue') && ['confirmed', 'preparing', 'ready', 'no_show'].includes(o.status))
    actions.push(act('Reissue pickup code', async () => { const r = ask('Reason for reissuing the QR/OTP (old code stops working):'); if (r) { await call(`/seller/orders/${id}/reissue-pickup`, { method: 'POST', body: { reason: r } }); toast('New code issued — customer sees it on their order page'); } }));
  if (can('refunds.manage')) for (const p of d.payments.filter((p) => ['captured', 'partially_refunded'].includes(p.status)))
    actions.push(act('Partial refund…', async () => { const amt = prompt('Refund amount in ₹'); if (!amt) return; const r = ask('Reason for the refund:'); if (r) await call(`/payments/${p.id}/refund`, { method: 'POST', body: { amountPaise: Math.round(Number(amt) * 100), reason: r } }); }));
  body.append(
    el('div', { class: 'spread' }, el('h2', {}, `Order #${o.orderNumber}`), el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => dlg.close() }, '×')),
    el('div', { class: 'row wrap' }, statusPill(o.status), o.cancelReason ? el('span', { class: 'small muted' }, o.cancelReason) : null),
    el('div', {}, el('strong', {}, o.customerName), ' · ', o.customerPhone ?? ''),
    el('div', {}, '🕒 ', `${dayFmt(o.pickupStart, tz)} ${windowFmt(o.pickupStart, o.pickupEnd, tz)}`),
    el('ul', {}, (o.items ?? []).map((i) => el('li', {}, `${i.qty} × ${i.name}${i.variant ? ` (${i.variant})` : ''}${i.addons.length ? ` + ${i.addons.join(', ')}` : ''} — ${rupees(i.lineTotalPaise)}`))),
    el('div', { class: 'spread' }, el('strong', {}, 'Total'), el('strong', {}, rupees(o.totalPaise ?? 0))),
    el('h3', {}, 'Payments'), d.payments.length ? el('ul', { class: 'timeline' }, d.payments.map((p) => el('li', {}, `${p.gateway} · ${p.status} · ${rupees(p.amount_paise)}`, el('div', { class: 'small muted mono' }, p.gateway_payment_id ?? p.gateway_order_id)))) : el('p', { class: 'muted small' }, 'No payment started'),
    d.refunds.length ? [el('h3', {}, 'Refunds'), el('ul', { class: 'timeline' }, d.refunds.map((r) => el('li', {}, `${rupees(r.amount_paise)} · ${r.status} · ${r.reason}`)))] : null,
    el('h3', {}, 'History'), el('ul', { class: 'timeline' }, d.history.map((h) => el('li', {}, `${timeFmt(h.at, tz)} — ${h.from_status ?? ''} → ${h.to_status}`, el('span', { class: 'muted small' }, ` (${h.actor ?? h.source}${h.reason ? `: ${h.reason}` : ''})`)))),
    actions.length ? el('div', { class: 'row wrap' }, actions) : null);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
}

// ═════════════ POS (staff-assisted walk-in) ═════════════
const posPrice = (p, base) => base - Math.round((base * (p.offerPct || 0)) / 100); // display only; server prices the order
let posCart = [];
let posMenu = null;
async function posTab() {
  posMenu = await call('/seller/products');
  const search = el('input', { type: 'search', placeholder: 'Search items… (type to filter)', autofocus: true, 'aria-label': 'Search items' });
  const grid = el('div', { class: 'pgrid' });
  const ticket = el('aside', { class: 'card ticket stack' });
  const drawGrid = () => {
    const q = search.value.trim().toLowerCase();
    grid.replaceChildren(...posMenu.products.filter((p) => !q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q)).map((p) =>
      el('button', { class: 'pbtn', disabled: !p.available, onclick: () => pickProduct(p) },
        el('strong', {}, vegMark(p.isVeg), p.name), el('span', { class: 'small muted' }, p.available ? rupees(posPrice(p, p.pricePaise)) + (p.variants.length > 1 ? '+' : '') + (p.offerPct ? ` · ${p.offerPct}% off` : '') : 'Sold out'))));
  };
  search.addEventListener('input', drawGrid);
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const first = grid.querySelector('button:not(:disabled)'); first?.click(); } });
  function pickProduct(p) {
    if (p.variants.length <= 1) return addLine(p, p.variants[0] ?? null);
    const dlg = el('dialog', { class: 'center' }, el('div', { class: 'sheet-body stack' }, el('h2', {}, p.name),
      p.variants.map((v) => el('button', { class: 'btn big', onclick: () => { addLine(p, v); dlg.close(); } }, `${v.name} · ${rupees(posPrice(p, p.pricePaise + v.priceDeltaPaise))}`)),
      el('button', { class: 'btn ghost', onclick: () => dlg.close() }, 'Cancel')));
    dlg.addEventListener('close', () => dlg.remove()); document.body.append(dlg); dlg.showModal();
  }
  function addLine(p, v) {
    const key = `${p.id}|${v?.id ?? ''}`;
    const ex = posCart.find((c) => c.key === key);
    if (ex) ex.qty++; else posCart.push({ key, p, v, qty: 1 });
    drawTicket();
  }
  const nameIn = el('input', { type: 'text', placeholder: 'Customer name (optional)', maxlength: 60 });
  const phoneIn = el('input', { type: 'tel', placeholder: 'Mobile (optional)', inputmode: 'numeric', maxlength: 14 });
  // Pickup time: ASAP (walk-in) or a later slot (pre-order taken at the counter / by phone).
  const slotSel = el('select', { 'aria-label': 'Pickup time' }, el('option', { value: 'asap' }, 'As soon as possible (walk-in)'));
  async function loadSlots() {
    const chosen = slotSel.value;
    const data = await api(`/stores/${me.tenant.slug}/slots?points=1`).catch(() => null);
    if (!data) return;
    slotSel.replaceChildren(el('option', { value: 'asap' }, data.asap ? `As soon as possible · ${windowFmt(data.asap.startsAt, data.asap.endsAt, tz)}` : 'As soon as possible'),
      ...data.slots.filter((s) => s.fits).map((s) => el('option', { value: s.id }, `Pre-order · ${dayFmt(s.startsAt, tz)} ${windowFmt(s.startsAt, s.endsAt, tz)}`)));
    if ([...slotSel.options].some((o) => o.value === chosen)) slotSel.value = chosen;
  }
  loadSlots();
  function drawTicket() {
    const total = posCart.reduce((t, c) => t + posPrice(c.p, c.p.pricePaise + (c.v?.priceDeltaPaise ?? 0)) * c.qty, 0);
    ticket.replaceChildren(el('h2', {}, 'Walk-in order'),
      posCart.length ? el('div', {}, posCart.map((c) => el('div', { class: 'line' },
        el('div', {}, `${c.p.name}${c.v ? ` (${c.v.name})` : ''}`, el('div', { class: 'row', style: 'margin-top:.2rem' },
          el('button', { class: 'icon-btn', 'aria-label': 'Less', onclick: () => { c.qty--; posCart = posCart.filter((x) => x.qty > 0); drawTicket(); } }, '−'), el('strong', {}, c.qty),
          el('button', { class: 'icon-btn', 'aria-label': 'More', onclick: () => { c.qty++; drawTicket(); } }, '+'))),
        el('div', { class: 'right' }, rupees(posPrice(c.p, c.p.pricePaise + (c.v?.priceDeltaPaise ?? 0)) * c.qty))))) : el('p', { class: 'muted' }, 'Tap items to add them.'),
      el('div', { class: 'spread' }, el('span', { class: 'muted small' }, 'Before tax'), el('strong', {}, rupees(total))),
      nameIn, phoneIn,
      el('label', { class: 'small' }, el('strong', {}, 'Pickup time'), slotSel),
      el('p', { class: 'small muted' }, 'The customer pays by scanning the QR on their phone (or open the payment page on this screen).'),
      el('button', { class: 'btn primary big', disabled: !posCart.length, onclick: createWalkin }, 'Create order & show payment QR'));
  }
  async function createWalkin(e) {
    e.target.disabled = true;
    try {
      const r = await call('/seller/orders', { method: 'POST', headers: { 'idempotency-key': uid() }, body: {
        items: posCart.map((c) => ({ productId: c.p.id, variantId: c.v?.id ?? null, qty: c.qty })),
        customer: { name: nameIn.value.trim() || undefined, phone: phoneIn.value.trim() || undefined },
        slot: slotSel.value,
      } });
      posCart = []; nameIn.value = ''; phoneIn.value = ''; slotSel.value = 'asap'; drawTicket(); loadSlots();
      showPayQr(r);
    } catch (err) { toast(err.message, 'bad'); e.target.disabled = false; }
  }
  page.replaceChildren(el('div', { class: 'pos' }, el('div', { class: 'stack' }, search, grid), ticket));
  drawGrid(); drawTicket(); search.focus();
}

function showPayQr(r) {
  const status = el('div', { class: 'banner warn', role: 'status' }, '⏳ Waiting for payment…');
  const after = el('div', { class: 'stack' });
  const openPay = el('a', { class: 'btn primary', href: r.localPayUrl ?? r.payUrl, target: '_blank', rel: 'noopener' }, 'Open payment page on this screen');
  const onLocalhost =/\/\/(localhost|127\.0\.0\.1)[:/]/.test(r.payUrl);
  const dlg = el('dialog', { class: 'center' }, el('div', { class: 'sheet-body stack', style: 'text-align:center' },
    el('p', { class: 'eyebrow' }, `Order #${r.orderNumber}`),
    el('h2', {}, `Scan to pay ${rupees(r.quote.totalPaise)}`),
    el('div', { class: 'payqr', html: r.payQrSvg, role: 'img', 'aria-label': 'Payment QR code' }),
    el('p', { class: 'small muted' }, `Pickup ${dayFmt(r.pickupStart, tz)} ${windowFmt(r.pickupStart, r.pickupEnd, tz)} · pay before ${timeFmt(r.holdExpiresAt, tz)}`),
    onLocalhost ? el('p', { class: 'small banner warn' }, 'This QR points to localhost, which a phone cannot open. Use “Open payment page” below, or start the server with PUBLIC_URL set to this PC’s Wi-Fi address.') : null,
    status, after,
    openPay,
    el('details', { class: 'small' }, el('summary', {}, 'Payment link'), el('input', { type: 'text', readonly: true, value: r.payUrl, onclick: (e) => e.target.select() })),
    el('button', { class: 'btn', onclick: () => dlg.close() }, 'Close')));
  let done = false;
  const paid = () => {
    if (done) return; done = true; clearInterval(poll); openPay.remove();
    status.className = 'banner ok';
    status.textContent = r.deal ? `✓ Paid — order #${r.orderNumber} is ready. Hand the food over now.` : `✓ Paid — order #${r.orderNumber} is in the kitchen queue`;
    after.replaceChildren(el('p', { class: 'small muted' }, r.deal
      ? 'The food is already cooked. Give it to the customer; it will show as Ready until you mark it collected in the Pickup tab.'
      : 'Next: the kitchen marks it Ready on the kitchen screen. When the customer comes, use the Pickup tab (order number + OTP, or scan their QR) to hand it over.'),
      el('button', { class: 'btn', onclick: () => { dlg.close(); orderDetail(r.orderId); } }, 'View order details'));
    toast(`Order #${r.orderNumber} paid`, 'ok');
  };
  const onEv = (e) => {
    if (e.detail.orderId !== r.orderId) return;
    if (e.detail.type === 'payment.confirmed') paid();
  };
  document.addEventListener('qp-event', onEv);
  // Fallback poll in case the socket is down.
  const poll = setInterval(async () => {
    const d = await call(`/seller/orders/${r.orderId}`).catch(() => null);
    const st = d?.order?.status;
    if (!st || st === 'pending_payment') return;
    if (['cancelled', 'refund_pending', 'refunded', 'expired'].includes(st)) { clearInterval(poll); status.className = 'banner bad'; status.textContent = `Order ${st.replace('_', ' ')}`; }
    else paid();
  }, 3000);
  dlg.addEventListener('close', () => { document.removeEventListener('qp-event', onEv); clearInterval(poll); dlg.remove(); });
  document.body.append(dlg); dlg.showModal();
}

// ═════════════ Pickup ═════════════
async function pickupTab() {
  const result = el('div');
  const qrIn = el('input', { type: 'text', placeholder: 'Scan or paste QR code (QP1.…)', autocomplete: 'off', 'aria-label': 'QR code' });
  const noIn = el('input', { type: 'number', placeholder: 'Order #', min: 1, 'aria-label': 'Order number', style: 'max-width:130px' });
  const otpIn = el('input', { type: 'text', placeholder: '6-digit OTP', inputmode: 'numeric', maxlength: 6, 'aria-label': 'OTP', style: 'max-width:160px' });
  const video = el('video', { playsinline: true, muted: true, class: 'hidden' });
  let stream, scanning = false;

  async function verify(payload) {
    result.replaceChildren(el('div', { class: 'skeleton', style: 'min-height:120px' }));
    try {
      const v = await call('/seller/pickup/verify', { method: 'POST', body: payload });
      const o = v.order;
      result.replaceChildren(el('div', { class: 'card stack verify-card' },
        el('div', { class: 'spread' }, el('h2', {}, `Order #${o.orderNumber}`), statusPill(o.status)),
        el('div', {}, el('strong', {}, o.customerName), ' · ', o.customerPhone, ' · via ', v.via.toUpperCase()),
        el('ul', {}, o.items.map((i) => el('li', { style: 'font-size:1.1rem' }, `${i.qty} × ${i.name}${i.variant ? ` (${i.variant})` : ''}${i.addons.length ? ` + ${i.addons.join(', ')}` : ''}`))),
        v.readyToCollect
          ? el('button', { class: 'btn ok big', onclick: async (e) => {
              e.target.disabled = true;
              try { await call('/seller/pickup/collect', { method: 'POST', body: payload }); result.replaceChildren(el('div', { class: 'banner ok', style: 'font-size:1.2rem' }, `✔ Order #${o.orderNumber} handed over`)); qrIn.value = ''; otpIn.value = ''; noIn.value = ''; qrIn.focus(); }
              catch (err) { result.replaceChildren(el('div', { class: 'banner bad' }, err.message)); }
            } }, '✔ Hand over & mark collected')
          : el('div', { class: 'banner warn' }, 'Not ready yet — the kitchen must mark it ready before hand-over.')));
    } catch (e) { result.replaceChildren(el('div', { class: 'banner bad', style: 'font-size:1.1rem' }, '✕ ', e.message)); }
  }
  async function toggleCamera(btn) {
    if (scanning) { stream?.getTracks().forEach((t) => t.stop()); video.classList.add('hidden'); scanning = false; btn.textContent = '📷 Scan with camera'; return; }
    if (!('BarcodeDetector' in window)) { toast('Camera scanning is not supported in this browser. Use a USB/Bluetooth scanner or type the code.', 'bad'); return; }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      video.srcObject = stream; await video.play(); video.classList.remove('hidden'); scanning = true; btn.textContent = 'Stop camera';
      const det = new window.BarcodeDetector({ formats: ['qr_code'] });
      const loop = async () => {
        if (!scanning) return;
        const codes = await det.detect(video).catch(() => []);
        const hit = codes.find((c) => c.rawValue.startsWith('QP1.'));
        if (hit) { toggleCamera(btn); qrIn.value = hit.rawValue; verify({ qr: hit.rawValue }); return; }
        requestAnimationFrame(loop);
      };
      loop();
    } catch (e) { toast(`Camera unavailable: ${e.message}`, 'bad'); }
  }
  const camBtn = el('button', { class: 'btn', onclick: (e) => toggleCamera(e.target) }, '📷 Scan with camera');
  page.replaceChildren(el('div', { class: 'stack', style: 'max-width:720px' },
    el('h2', {}, 'Verify pickup'),
    el('div', { class: 'card stack scan' }, el('strong', {}, 'QR code'), el('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); if (qrIn.value.trim()) verify({ qr: qrIn.value.trim() }); } }, qrIn, el('button', { class: 'btn dark' }, 'Verify')), camBtn, video),
    el('div', { class: 'card stack' }, el('strong', {}, 'Or order number + OTP'), el('form', { class: 'row wrap', onsubmit: (e) => { e.preventDefault(); verify({ orderNumber: noIn.value, otp: otpIn.value }); } }, noIn, otpIn, el('button', { class: 'btn dark' }, 'Verify'))),
    result));
  qrIn.focus();
}

// ═════════════ Slots ═════════════
let slotsDate = null;
async function slotsTab() {
  const date = slotsDate ?? todayKey(tz);
  const { slots } = await call(`/seller/slots?date=${date}`);
  if (current !== 'slots') return;
  const now = Date.now();
  page.replaceChildren(
    el('div', { class: 'spread', style: 'margin-bottom:.8rem' }, el('h2', {}, 'Pickup slots'),
      el('div', { class: 'row' }, el('input', { type: 'date', value: date, onchange: (e) => { slotsDate = e.target.value; render(); } }),
        can('slots.manage') ? el('button', { class: 'btn sm', onclick: async () => { const r = await call('/seller/slots/generate', { method: 'POST' }); toast(`${r.created} slot(s) created`); render(); } }, 'Generate slots') : null)),
    slots.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['Window', 'Kitchen load (plates)', 'Pickups', 'State', ''].map((h) => el('th', {}, h)))),
      el('tbody', {}, slots.map((s) => {
        const pct = s.maxPrepPoints ? Math.round((s.usedPrepPoints / s.maxPrepPoints) * 100) : 100;
        const past = new Date(s.endsAt).getTime() < now;
        return el('tr', { style: past ? 'opacity:.55' : '' },
          el('td', {}, windowFmt(s.startsAt, s.endsAt, tz)),
          el('td', {}, el('div', { class: 'row' }, el('div', { class: `bar grow ${pct > 80 ? 'hot' : ''}` }, el('span', { style: `width:${pct}%` })), el('span', { class: 'num small' }, `${s.usedPrepPoints}/${s.maxPrepPoints}`))),
          el('td', { class: 'num' }, `${s.usedPickups}/${s.maxPickups}`),
          el('td', {}, s.closed ? el('span', { class: 'pill bad' }, `Closed${s.closeReason ? `: ${s.closeReason}` : ''}`) : pct >= 100 || s.usedPickups >= s.maxPickups ? el('span', { class: 'pill warn' }, 'Full') : el('span', { class: 'pill ok' }, 'Open')),
          el('td', {}, can('slots.manage') && !past ? el('div', { class: 'row' },
            el('button', { class: 'btn sm', onclick: async () => {
              const body = s.closed ? { closed: false } : { closed: true, reason: prompt('Reason for closing this slot (optional):') ?? '' };
              try { await call(`/seller/slots/${s.id}`, { method: 'PATCH', body }); render(); } catch (e) { toast(e.message, 'bad'); }
            } }, s.closed ? 'Reopen' : 'Close'),
            el('button', { class: 'btn sm', onclick: async () => {
              const p = prompt('How many plates can the kitchen make in this slot?', s.maxPrepPoints); if (p === null) return;
              const k = prompt('Max pickups for this slot', s.maxPickups); if (k === null) return;
              try { await call(`/seller/slots/${s.id}`, { method: 'PATCH', body: { maxPrepPoints: Number(p), maxPickups: Number(k) } }); render(); } catch (e) { toast(e.message, 'bad'); }
            } }, 'Capacity')) : null));
      })))) : el('div', { class: 'empty' }, el('span', { class: 'big-emoji' }, '🗓'), 'No slots on this date (closed day or outside the booking horizon).'));
}

// ═════════════ Inventory ═════════════
async function inventoryTab() {
  const [{ ingredients }, { movements }] = await Promise.all([call('/seller/inventory'), call('/seller/inventory/movements')]);
  if (current !== 'inventory') return;
  const fmt = (n, u) => `${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 1 })} ${u}`;
  const form = can('inventory.adjust') ? (() => {
    const ing = el('select', { 'aria-label': 'Ingredient' }, ingredients.map((i) => el('option', { value: i.id }, `${i.name} (${i.unit})`)));
    const kind = el('select', { 'aria-label': 'Type' }, [['purchase', 'Purchase / received'], ['wastage', 'Wastage'], ['adjustment', 'Correction (+/−)']].map(([v, l]) => el('option', { value: v }, l)));
    const qty = el('input', { type: 'number', step: '0.1', placeholder: 'Qty', required: true, 'aria-label': 'Quantity' });
    const unit = el('select', { 'aria-label': 'Unit' }, ['g', 'kg', 'ml', 'l', 'pc', 'dozen'].map((u) => el('option', {}, u)));
    const why = el('input', { type: 'text', placeholder: 'Reason (required)', required: true, minlength: 3, 'aria-label': 'Reason' });
    const syncUnit = () => { const u = ingredients.find((i) => i.id === ing.value)?.unit; unit.value = u === 'g' ? 'kg' : u === 'ml' ? 'l' : 'pc'; };
    ing.addEventListener('change', syncUnit); syncUnit();
    return el('form', { class: 'card row wrap', onsubmit: async (e) => {
      e.preventDefault();
      try { const r = await call('/seller/inventory/adjust', { method: 'POST', body: { ingredientId: ing.value, kind: kind.value, qty: Number(qty.value), unit: unit.value, reason: why.value } }); toast(`Recorded ${r.delta > 0 ? '+' : ''}${r.delta} ${r.unit}`, 'ok'); render(); }
      catch (err) { toast(err.message, 'bad'); }
    } }, el('strong', {}, 'Record stock'), ing, kind, qty, unit, why, el('button', { class: 'btn dark' }, 'Save'));
  })() : null;
  page.replaceChildren(el('div', { class: 'stack' },
    el('div', { class: 'spread' }, el('h2', {}, 'Ingredients — PrepSense'), el('span', { class: 'small muted' }, 'Confirmed demand = paid orders not yet prepared. Walk-in buffer is a plan, not an order.')),
    el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['Ingredient', 'On hand', 'Confirmed demand', 'Available', 'Shortage', 'Walk-in buffer need', 'Shortage incl. buffer', ''].map((h, i) => el('th', { class: i && i < 7 ? 'num' : '' }, h)))),
      el('tbody', {}, ingredients.map((i) => el('tr', {},
        el('td', {}, i.name), el('td', { class: 'num' }, fmt(i.onHand, i.unit)), el('td', { class: 'num' }, fmt(i.confirmedDemand, i.unit)),
        el('td', { class: 'num' }, fmt(i.available, i.unit)), el('td', { class: 'num' }, i.shortage ? el('strong', { style: 'color:var(--bad)' }, fmt(i.shortage, i.unit)) : '—'),
        el('td', { class: 'num' }, i.walkinBufferNeed ? fmt(i.walkinBufferNeed, i.unit) : '—'), el('td', { class: 'num' }, i.shortageWithBuffer ? fmt(i.shortageWithBuffer, i.unit) : '—'),
        el('td', {}, i.low ? el('span', { class: 'pill bad' }, '⚠ Low') : el('span', { class: 'pill ok' }, 'OK'))))))),
    form,
    el('h2', {}, 'Stock ledger (latest 200)'),
    el('div', { class: 'table-wrap', style: 'max-height:360px' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['Time', 'Ingredient', 'Type', 'On-hand Δ', 'Reserved Δ', 'Reason / ref', 'By'].map((h) => el('th', {}, h)))),
      el('tbody', {}, movements.map((m) => el('tr', {}, el('td', {}, `${dayFmt(m.created_at, tz)} ${timeFmt(m.created_at, tz)}`), el('td', {}, m.name), el('td', {}, m.kind),
        el('td', { class: 'num' }, m.on_hand_delta ? `${m.on_hand_delta > 0 ? '+' : ''}${m.on_hand_delta} ${m.unit}` : ''), el('td', { class: 'num' }, m.reserved_delta ? `${m.reserved_delta > 0 ? '+' : ''}${m.reserved_delta}` : ''),
        el('td', { class: 'small' }, m.reason ?? (m.ref_type === 'order' ? `order ${m.ref_id.slice(0, 8)}` : m.ref_type ?? '')), el('td', { class: 'small' }, m.actor ?? 'system'))))))));
}

// ═════════════ Menu ═════════════
async function menuTab() {
  const menu = await call('/seller/products');
  if (current !== 'menu') return;
  const owner = can('catalog.manage');
  const catName = (id) => menu.categories.find((c) => c.id === id)?.name ?? '—';
  page.replaceChildren(el('div', { class: 'stack' },
    el('div', { class: 'spread' }, el('h2', {}, 'Menu, stock & offers'),
      owner ? el('div', { class: 'row wrap' }, el('button', { class: 'btn primary', onclick: () => productEditor(menu, null) }, '+ Add new item')) : null),
    el('p', { class: 'muted small' }, 'Tap the switch to mark an item sold out (or back in stock) at any time — it disappears from ordering immediately. Price and offer changes apply to new orders only; past orders keep what the customer paid.'),
    el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['Item', 'Category', 'Price', 'Offer', 'In stock', ''].map((h) => el('th', {}, h)))),
      el('tbody', {}, menu.products.map((p) => el('tr', {},
        el('td', {}, el('div', { class: 'row' }, vegMark(p.isVeg), el('strong', {}, p.name)), el('div', { class: 'small muted' }, p.variants.map((v) => `${v.name} ${v.priceDeltaPaise ? `+${rupees(v.priceDeltaPaise)}` : ''}`).join(' · '))),
        el('td', { class: 'small' }, catName(p.categoryId)),
        el('td', {}, p.offerPct ? [el('s', { class: 'muted small' }, rupees(p.pricePaise)), ' ', rupees(p.pricePaise - Math.round(p.pricePaise * p.offerPct / 100))] : rupees(p.pricePaise)),
        el('td', {}, p.offerPct ? el('span', { class: 'pill ok' }, `${p.offerPct}% off${p.offerLabel ? ` · ${p.offerLabel}` : ''}${p.offerEndsAt ? ` · till ${timeFmt(p.offerEndsAt, tz)}` : ''}`)
          : p.offer?.pct ? el('span', { class: 'pill neutral' }, 'Offer ended') : el('span', { class: 'muted small' }, '—')),
        el('td', {}, el('label', { class: 'row' }, el('input', { type: 'checkbox', checked: p.available, onchange: async (e) => {
          try { await call(`/seller/products/${p.id}`, { method: 'PATCH', body: { available: e.target.checked } }); toast(`${p.name}: ${e.target.checked ? 'back in stock' : 'sold out'}`); render(); }
          catch (err) { toast(err.message, 'bad'); e.target.checked = !e.target.checked; }
        } }), p.available ? 'In stock' : el('strong', { style: 'color:var(--bad)' }, 'SOLD OUT'))),
        el('td', {}, owner ? el('div', { class: 'row wrap' },
          el('button', { class: 'btn sm', onclick: () => productEditor(menu, p) }, 'Edit'),
          el('button', { class: 'btn sm', onclick: () => offerEditor(p) }, p.offerPct ? 'Change offer' : '% Offer')) : null))))))));
}

// % offer on one item: discount, optional label and end time.
function offerEditor(p) {
  const pct = el('input', { type: 'number', min: 0, max: 90, step: 1, value: p.offer?.pct || 10 });
  const label = el('input', { type: 'text', maxlength: 40, placeholder: 'e.g. Happy hour, Opening offer', value: p.offer?.label ?? '' });
  const ends = el('input', { type: 'time', value: '' });
  const preview = el('p', { class: 'small' });
  const paint = () => { const n = Number(pct.value) || 0; preview.textContent = `Customers pay ${rupees(p.pricePaise - Math.round(p.pricePaise * n / 100))} instead of ${rupees(p.pricePaise)} (sizes get the same % off; add-ons stay full price).`; };
  pct.addEventListener('input', paint);
  const save = async (offerPct) => {
    let offerEndsAt = null;
    if (offerPct && ends.value) {
      const [h, m] = ends.value.split(':').map(Number);
      const d = new Date(); d.setHours(h, m, 0, 0); if (d < new Date()) d.setDate(d.getDate() + 1);
      offerEndsAt = d.toISOString();
    }
    try { await call(`/seller/products/${p.id}`, { method: 'PATCH', body: { offerPct, offerLabel: offerPct ? label.value.trim() || null : null, offerEndsAt } }); toast(offerPct ? `${p.name}: ${offerPct}% off` : `${p.name}: offer removed`, 'ok'); dlg.close(); render(); }
    catch (e) { toast(e.message, 'bad'); }
  };
  const dlg = el('dialog', { class: 'center' }, el('div', { class: 'sheet-body stack' },
    el('h2', {}, `Offer on ${p.name}`),
    el('label', { class: 'field' }, 'Discount %', pct),
    el('label', { class: 'field' }, 'Label shown to customers (optional)', label),
    el('label', { class: 'field' }, 'Ends at (optional, leave empty to keep it on)', ends),
    preview,
    el('div', { class: 'row wrap' },
      el('button', { class: 'btn primary', onclick: () => save(Math.max(0, Math.min(90, Math.round(Number(pct.value) || 0)))) }, 'Save offer'),
      p.offer?.pct ? el('button', { class: 'btn danger', onclick: () => save(0) }, 'Remove offer') : null,
      el('button', { class: 'btn', onclick: () => dlg.close() }, 'Cancel'))));
  paint();
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
}

// Add a new item (with sizes and add-ons) or edit an existing one.
function productEditor(menu, p) {
  const isNew = !p;
  const name = el('input', { type: 'text', maxlength: 80, required: true, value: p?.name ?? '' });
  const desc = el('input', { type: 'text', maxlength: 300, value: p?.description ?? '', placeholder: 'Short description (optional)' });
  const price = el('input', { type: 'number', min: 0, step: 1, required: true, value: p ? p.pricePaise / 100 : '' });
  const prep = el('input', { type: 'number', min: 0, max: 1000, step: 1, value: p?.prepPoints ?? 1 });
  const veg = el('select', {}, el('option', { value: 'true' }, '🟢 Veg'), el('option', { value: 'false' }, '🔴 Non-veg'));
  veg.value = String(p?.isVeg ?? true);
  const cat = el('select', {}, menu.categories.map((c) => el('option', { value: c.id }, c.name)), el('option', { value: '__new' }, '+ New category…'));
  if (p?.categoryId) cat.value = p.categoryId;
  const newCat = el('input', { type: 'text', maxlength: 40, placeholder: 'New category name', class: 'hidden' });
  cat.addEventListener('change', () => newCat.classList.toggle('hidden', cat.value !== '__new'));
  const sizes = el('input', { type: 'text', placeholder: 'e.g. 6 pcs=0, 10 pcs=40  (extra ₹ per size)' });
  const addons = el('input', { type: 'text', placeholder: 'e.g. Cheese=20, Mayo=10' });
  const err = el('div', { role: 'alert' });
  const parsePairs = (s) => s.split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const [n, v] = x.split('='); return { name: n.trim(), rupees: Number(v ?? 0) }; });
  const dlg = el('dialog', { class: 'center' }, el('form', { class: 'sheet-body stack', onsubmit: async (e) => {
    e.preventDefault(); err.replaceChildren();
    const body = { name: name.value.trim(), description: desc.value.trim(), pricePaise: Math.round(Number(price.value) * 100), prepPoints: Number(prep.value), isVeg: veg.value === 'true' };
    if (cat.value === '__new') { if (!newCat.value.trim()) { err.replaceChildren(el('div', { class: 'banner bad' }, 'Enter the new category name')); return; } }
    try {
      if (isNew) {
        Object.assign(body, cat.value === '__new' ? { newCategory: newCat.value.trim() } : { categoryId: cat.value },
          { variants: parsePairs(sizes.value).map((v) => ({ name: v.name, priceDeltaPaise: Math.round(v.rupees * 100) })), addons: parsePairs(addons.value).map((a) => ({ name: a.name, pricePaise: Math.round(a.rupees * 100) })) });
        await call('/seller/products', { method: 'POST', body });
        toast(`${body.name} added to the menu`, 'ok');
      } else {
        let categoryId = cat.value;
        if (cat.value === '__new') categoryId = (await call('/seller/categories', { method: 'POST', body: { name: newCat.value.trim() } })).id;
        await call(`/seller/products/${p.id}`, { method: 'PATCH', body: { ...body, categoryId } });
        toast(`${body.name} saved`, 'ok');
      }
      dlg.close(); render();
    } catch (x) { err.replaceChildren(el('div', { class: 'banner bad' }, x.message)); }
  } },
    el('h2', {}, isNew ? 'Add new item' : `Edit ${p.name}`),
    el('label', { class: 'field' }, 'Name', name),
    el('label', { class: 'field' }, 'Description', desc),
    el('div', { class: 'row wrap' }, el('label', { class: 'field' }, 'Price ₹', price), el('label', { class: 'field' }, 'Type', veg), el('label', { class: 'field' }, 'Counts as how many plates? (1 for a plate, 0 for drinks)', prep)),
    el('label', { class: 'field' }, 'Category', cat), newCat,
    isNew ? [el('label', { class: 'field' }, 'Sizes (optional)', sizes), el('label', { class: 'field' }, 'Add-ons (optional)', addons)] : null,
    isNew ? null : el('p', { class: 'small muted' }, 'Sizes and add-ons of existing items stay as they are.'),
    err,
    el('div', { class: 'row wrap' },
      el('button', { class: 'btn primary', type: 'submit' }, isNew ? 'Add to menu' : 'Save'),
      !isNew ? el('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (!confirm(`Remove ${p.name} from the menu? Past orders are kept.`)) return;
        try { await call(`/seller/products/${p.id}/archive`, { method: 'POST' }); toast(`${p.name} removed`); dlg.close(); render(); } catch (x) { toast(x.message, 'bad'); }
      } }, 'Remove from menu') : null,
      el('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'))));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
}

// ═════════════ Reports ═════════════
let reportDate = null;
async function reportsTab() {
  const date = reportDate ?? todayKey(tz);
  const [r, inv] = await Promise.all([call(`/seller/reports/daily?date=${date}`), call(`/seller/reports/inventory?date=${date}`)]);
  if (current !== 'reports') return;
  const kpi = (l, v) => el('div', { class: 'kpi' }, el('div', { class: 'l' }, l), el('div', { class: 'v' }, v));
  const f = (n, u) => `${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 1 })}${u ? ` ${u}` : ''}`;
  page.replaceChildren(el('div', { class: 'stack' },
    el('div', { class: 'spread' }, el('h2', {}, 'Daily report'), el('div', { class: 'row no-print' }, el('input', { type: 'date', value: date, onchange: (e) => { reportDate = e.target.value; render(); } }), el('button', { class: 'btn sm', onclick: () => print() }, 'Print'))),
    el('div', { class: 'kpis' }, kpi('Gross sales', rupees(r.grossSalesPaise)), kpi('Net sales', rupees(r.netSalesPaise)), kpi('Taxes', rupees(r.taxPaise)), kpi('Paid orders', r.paidOrders),
      kpi('Avg order', rupees(r.averageOrderValuePaise)), kpi('Collected', r.collected), kpi('No-shows', r.noShows), kpi('Cancelled', r.cancelled),
      kpi('Refunded', rupees(r.refundedPaise)), kpi('Refund pending', rupees(r.refundPendingPaise)), kpi('Slot utilisation', `${r.slotUtilisation.percent}%`), kpi('Avg prep', r.avgPrepMinutes ? `${r.avgPrepMinutes.toFixed(1)} min` : '—')),
    el('p', { class: 'small muted' }, `Channels — online ${r.channels.online}, stall QR ${r.channels.walkinSelf}, POS ${r.channels.walkinPos}. Unpaid/expired: ${r.unpaidExpired}.`),
    el('h3', {}, 'Product mix'),
    el('div', { class: 'table-wrap' }, el('table', { class: 'data' }, el('thead', {}, el('tr', {}, ['Item', 'Qty', 'Sales'].map((h, i) => el('th', { class: i ? 'num' : '' }, h)))),
      el('tbody', {}, r.productMix.length ? r.productMix.map((m) => el('tr', {}, el('td', {}, `${m.name}${m.variant ? ` (${m.variant})` : ''}`), el('td', { class: 'num' }, m.qty), el('td', { class: 'num' }, rupees(m.salesPaise)))) : el('tr', {}, el('td', { colspan: 3, class: 'muted' }, 'No sales'))))),
    el('h3', {}, 'Payments'),
    el('div', { class: 'row wrap' }, r.paymentStatus.map((p) => el('span', { class: 'pill neutral' }, `${p.status}: ${p.count} · ${rupees(p.amountPaise)}`))),
    el('h3', {}, 'Inventory movement'),
    el('div', { class: 'table-wrap' }, el('table', { class: 'data' }, el('thead', {}, el('tr', {}, ['Ingredient', 'Opening', 'Purchases', 'Reserved', 'Consumed', 'Wastage', 'Adjust', 'Closing'].map((h, i) => el('th', { class: i ? 'num' : '' }, h)))),
      el('tbody', {}, inv.rows.map((x) => el('tr', {}, el('td', {}, x.name), ...[x.opening, x.purchases, x.reservations, x.consumption, x.wastage, x.adjustments, x.closing].map((v) => el('td', { class: 'num' }, f(v, x.unit))))))))));
}

// ═════════════ Settings ═════════════
async function settingsTab() {
  const { settings: s } = await call('/seller/settings');
  if (current !== 'settings') return;
  const editable = can('settings.manage');
  const fields = [
    ['slotMinutes', 'Slot length (minutes)'], ['maxPrepPoints', 'Plates the kitchen can make per slot'], ['maxPickups', 'Default pickups per slot'],
    ['leadMinutes', 'Minimum lead time (minutes)'], ['holdMinutes', 'Unpaid hold (minutes)'], ['graceMinutes', 'No-show grace after window (minutes)'],
    ['horizonDays', 'Booking horizon (days ahead)'], ['taxBps', 'Tax (basis points, 500 = 5%)'], ['feePaise', 'Convenience fee (paise)'],
    ['cancelCutoffHours', 'Customer can cancel until (hours before pickup)'], ['cancelRefundPct', 'Refund on customer cancel (%)'],
    ['surplusDiscountPct', 'Not-collected deal discount (%)'], ['surplusOfferMinutes', 'Deal stays on sale (minutes)'],
  ];
  const inputs = Object.fromEntries(fields.map(([k]) => [k, el('input', { type: 'number', value: s[k], disabled: !editable, min: 0 })]));
  const accepting = el('input', { type: 'checkbox', checked: s.acceptingOrders, disabled: !editable });
  const autoDeals = el('input', { type: 'checkbox', checked: s.autoOfferNoShows, disabled: !editable });
  const enforce = el('select', { disabled: !editable }, [['off', 'Off'], ['warn', 'Warn only'], ['block', 'Block orders when short']].map(([v, l]) => el('option', { value: v, selected: s.stockEnforcement === v }, l)));
  const open = el('input', { type: 'text', value: (s.hours.mon?.[0] ?? ['11:00', '22:30']).join('-'), disabled: !editable, pattern: '\\d{2}:\\d{2}-\\d{2}:\\d{2}' });
  const holidays = el('input', { type: 'text', value: s.closedDates.join(', '), disabled: !editable, placeholder: 'YYYY-MM-DD, …' });
  const policy = el('textarea', { rows: 3, disabled: !editable }, s.cancellationPolicy);
  const qrBox = el('div', { class: 'store-qrs' });
  page.replaceChildren(el('div', { class: 'stack', style: 'max-width:820px' },
    el('h2', {}, 'Store settings'),
    !editable ? el('div', { class: 'banner info' }, 'Only the owner can change settings.') : null,
    el('form', { class: 'card stack', onsubmit: async (e) => {
      e.preventDefault();
      const [a, b] = open.value.split('-').map((x) => x.trim());
      const day = [[a, b]];
      const body = { ...Object.fromEntries(fields.map(([k]) => [k, Number(inputs[k].value)])), acceptingOrders: accepting.checked, autoOfferNoShows: autoDeals.checked, stockEnforcement: enforce.value,
        hours: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, day])),
        closedDates: holidays.value.split(',').map((x) => x.trim()).filter(Boolean), cancellationPolicy: policy.value };
      try { await call('/seller/settings', { method: 'PATCH', body }); toast('Settings saved. New slots use the new rules; existing slots keep their capacity.', 'ok'); }
      catch (err) { toast(err.message, 'bad'); }
    } },
      el('label', { class: 'row', style: 'font-weight:700' }, accepting, 'Accepting new orders (untick to pause ordering instantly)'),
      el('div', { class: 'kpis' }, fields.map(([k, l]) => el('label', { class: 'field' }, l, inputs[k]))),
      el('label', { class: 'row', style: 'font-weight:700' }, autoDeals, 'Put not-collected pre-orders on sale automatically (discounted deals)'),
      el('p', { class: 'small muted' }, 'The customer terms (shown before payment) are written from these numbers automatically.'),
      el('label', { class: 'field' }, 'Opening hours, every day (HH:MM-HH:MM)', open),
      el('label', { class: 'field' }, 'Holidays / closed dates', holidays),
      el('label', { class: 'field' }, 'Stock check when ordering', enforce),
      el('label', { class: 'field' }, 'Extra note for customers (optional)', policy),
      editable ? el('button', { class: 'btn primary' }, 'Save settings') : null),
    el('h2', {}, 'Store QR codes'), el('p', { class: 'muted small' }, 'Print these. The stall QR sends customers to ASAP walk-in ordering.'), qrBox));
  for (const [label, q] of [['Order ahead', ''], ['Order at the stall', '?walkin=1']]) {
    const res = await fetch(`/api/v1/seller/store-qr.svg${q}`, { headers: { authorization: `Bearer ${token}` } });
    if (res.ok) qrBox.append(el('div', { class: 'card', style: 'text-align:center' }, el('strong', {}, label), el('div', { html: await res.text() }), el('div', { class: 'small muted mono' }, `${location.origin}/s/${me.tenant.slug}${q}`)));
  }
}
