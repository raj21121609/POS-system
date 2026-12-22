// Customer PWA: menu → cart → pickup slot → pay → live order tracking with QR + OTP.
import { api, rupees, timeFmt, dayFmt, windowFmt, el, toast, uid, statusPill, vegMark, connectSocket } from '/assets/shared/api.js';

const app = document.getElementById('app');
const TZ = 'Asia/Kolkata';
const params = new URLSearchParams(location.search);

// ── offline banner + service worker ──
const offline = document.getElementById('offline');
const syncOnline = () => offline.classList.toggle('hidden', navigator.onLine);
addEventListener('online', syncOnline); addEventListener('offline', syncOnline); syncOnline();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

// ── local storage helpers (order access keys never leave the device except to our API) ──
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};
const orderKey = (id) => store.get(`qp_order_${id}`, null)?.key;
function rememberOrder(id, key, slug, number) {
  store.set(`qp_order_${id}`, { key, slug, number, at: Date.now() });
  const list = store.get('qp_orders', []).filter((o) => o.id !== id);
  store.set('qp_orders', [{ id, slug, number, at: Date.now() }, ...list].slice(0, 20));
}

// ── routing ──
const m1 = location.pathname.match(/^\/s\/([a-z0-9-]+)\/?$/);
const m2 = location.pathname.match(/^\/s\/([a-z0-9-]+)\/o\/([0-9a-f-]{36})\/?$/);
const m3 = location.pathname.match(/^\/pay\/([0-9a-f-]{36})\/?$/);
const hashKey = new URLSearchParams(location.hash.slice(1)).get('k');

if (m2) trackPage(m2[1], m2[2]);
else if (m3) payLinkPage(m3[1]);
else if (m1) menuPage(m1[1]);
else app.replaceChildren(el('div', { class: 'empty' }, 'Store not found.'));

/** Display only — the server recomputes every price. Same rounding as the server. */
const offerPrice = (p, base) => base - Math.round((base * (p.offerPct || 0)) / 100);

function fail(err) {
  app.replaceChildren(el('div', { class: 'track' }, el('div', { class: 'banner bad' }, err.message ?? String(err)),
    el('button', { class: 'btn', onclick: () => location.reload() }, 'Try again')));
}

// ═══════════════════ MENU ═══════════════════
async function menuPage(slug) {
  const walkin = params.get('walkin') === '1';
  let info, menu;
  try { [info, menu] = await Promise.all([api(`/stores/${slug}`), api(`/stores/${slug}/menu`)]); }
  catch (e) { return fail(e); }
  document.title = `${info.name} · Order ahead`;
  const cartKey = `qp_cart_${slug}`;
  let cart = store.get(cartKey, []);
  let vegOnly = false;
  let activeCat = 'all';
  const saveCart = () => { store.set(cartKey, cart); renderCartBar(); };

  const head = el('header', { class: 'store-head' },
    el('p', { class: 'eyebrow', style: 'color:#e9c77b' }, 'TRINETRA QuickPick'),
    el('h1', {}, info.name),
    el('div', { class: 'meta' },
      info.openNow && info.acceptingOrders ? el('span', { class: 'pill ok' }, '● Open now') : el('span', { class: 'pill bad' }, info.acceptingOrders ? '● Closed now' : '● Not taking orders'),
      el('span', {}, info.branch.name),
      info.hoursToday.length ? el('span', {}, `Today ${info.hoursToday.map(([a, b]) => `${a}–${b}`).join(', ')}`) : el('span', {}, 'Closed today')),
    walkin ? el('div', { class: 'walkin-flag' }, '📍 Ordering at the stall — your order joins the next available pickup slot.')
      : el('div', { class: 'walkin-flag' }, '📅 Pre-order available — order now for ASAP pickup, or choose “Schedule” at checkout to pick a later time (today or tomorrow).'),
    el('button', { class: 'link-btn', onclick: () => showTerms(info.terms) }, 'Terms & conditions'));

  const recent = store.get('qp_orders', []).filter((o) => o.slug === slug && Date.now() - o.at < 12 * 3600e3);
  const activeOrders = recent.length ? el('div', { class: 'active-orders' }, el('p', { class: 'eyebrow' }, 'Your recent orders'),
    recent.slice(0, 3).map((o) => el('a', { class: 'active-order', href: `/s/${slug}/o/${o.id}` }, `Order #${o.number}`, el('span', { class: 'muted small' }, 'Track →')))) : null;

  const chips = el('div', { class: 'chips', role: 'toolbar', 'aria-label': 'Menu filters' });
  const menuBox = el('div', { class: 'menu' });
  const toolbar = el('div', { class: 'toolbar' }, chips);
  const cartBar = el('div', { class: 'cartbar hidden' });
  const readyBox = el('div');
  app.replaceChildren(head, activeOrders ?? '', readyBox, toolbar, menuBox, cartBar);

  // ── "Ready now" discounted offers (food a no-show customer didn't collect). Buying is optional. ──
  async function renderOffers() {
    const data = await api(`/stores/${slug}/offers`).catch(() => null);
    const offers = info.acceptingOrders ? data?.offers ?? [] : [];
    dealsCount = offers.length; renderChips();
    readyBox.replaceChildren(el('section', { class: `ready-now ${offers.length ? '' : 'empty'}`, id: 'deals' },
      el('h2', {}, '🔥 Discounted deals · ready now'),
      el('p', { class: 'small muted' }, offers.length
        ? 'Pre-orders that were not collected in time, already cooked and waiting at the counter. Grab one at a discount if you like — it is ready as soon as you pay.'
        : 'No deals right now. When a pre-order is not collected in time, it shows up here at a discounted price. Check back later!'),
      offers.map((o) => el('article', { class: 'offer' },
        el('div', {},
          el('div', { class: 'offer-items' }, o.items.map((i) => el('div', {}, vegMark(i.isVeg), ` ${i.qty} × ${i.name}${i.variant ? ` (${i.variant})` : ''}${i.addons.length ? ` + ${i.addons.join(', ')}` : ''}`))),
          el('div', { class: 'offer-price' }, el('s', { class: 'muted' }, rupees(o.originalPaise)), ' ', el('strong', {}, rupees(o.pricePaise)), ' ', el('span', { class: 'pill ok' }, `${o.discountPct}% off`)),
          el('div', { class: 'small muted' }, `Available until ${timeFmt(o.expiresAt, TZ)}`)),
        el('button', { class: 'btn primary', onclick: () => buyOffer(o) }, 'Grab deal')))));
  }
  let dealsCount = 0;
  function buyOffer(o) {
    const saved = store.get('qp_customer', {});
    const idemKey = uid();
    const nameIn = el('input', { type: 'text', autocomplete: 'given-name', maxlength: 60, value: saved.name ?? '', required: true });
    const phoneIn = el('input', { type: 'tel', autocomplete: 'tel-national', inputmode: 'numeric', maxlength: 14, value: saved.phone ?? '', required: true, placeholder: '10-digit mobile' });
    const err = el('div', { role: 'alert' });
    const payBtn = el('button', { class: 'btn primary big', type: 'submit' }, `Pay ${rupees(o.pricePaise)} securely`);
    const dlg = el('dialog', { class: 'sheet', 'aria-label': 'Ready-now offer' }, el('div', { class: 'sheet-body' },
      el('div', { class: 'spread' }, el('h2', {}, 'Ready now'), el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => dlg.close() }, '×')),
      el('div', { class: 'stack' }, o.items.map((i) => el('div', { class: 'row' }, vegMark(i.isVeg), `${i.qty} × ${i.name}${i.variant ? ` (${i.variant})` : ''}`))),
      el('div', { class: 'totals' }, el('div', { class: 'spread' }, el('span', {}, 'Usual price'), el('s', {}, rupees(o.originalPaise))),
        el('div', { class: 'spread grand' }, el('span', {}, `You pay (${o.discountPct}% off, incl. taxes)`), el('span', {}, rupees(o.pricePaise)))),
      el('form', { class: 'stack', style: 'margin-top:1rem', onsubmit: async (e) => {
        e.preventDefault(); payBtn.disabled = true; err.replaceChildren();
        store.set('qp_customer', { name: nameIn.value.trim(), phone: phoneIn.value.trim() });
        try {
          const order = await api(`/offers/${o.id}/buy`, { method: 'POST', headers: { 'idempotency-key': idemKey }, body: { store: slug, customer: { name: nameIn.value, phone: phoneIn.value } } });
          rememberOrder(order.orderId, order.accessKey, slug, order.orderNumber);
          await startCheckout(order.orderId, order.accessKey, slug);
        } catch (x) { err.replaceChildren(el('div', { class: 'banner bad' }, x.message)); payBtn.disabled = false; if (x.code === 'offer_gone') renderOffers(); }
      } },
        el('label', { class: 'field' }, 'Your name', nameIn),
        el('label', { class: 'field' }, 'Mobile number', phoneIn),
        termsBox([
          `This food is already cooked and ready for pickup as soon as you pay. Please collect it before ${timeFmt(o.expiresAt, TZ)}.`,
          'Discounted deals cannot be cancelled and are not refundable.',
          'If you do not collect it in time, the money is not refunded.',
        ]),
        err, payBtn)));
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg); dlg.showModal();
  }
  renderOffers();
  setInterval(renderOffers, 30_000);

  function renderChips() {
    const mk = (id, label) => el('button', { class: 'chip', 'aria-pressed': String(activeCat === id), onclick: () => { activeCat = id; renderChips(); renderMenu(); } }, label);
    chips.replaceChildren(
      el('button', { class: 'chip veg', 'aria-pressed': String(vegOnly), onclick: () => { vegOnly = !vegOnly; renderChips(); renderMenu(); } }, vegMark(true), ' Veg only'),
      el('button', { class: `chip deals ${dealsCount ? 'has' : ''}`, onclick: () => document.getElementById('deals')?.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, `🔥 Deals${dealsCount ? ` (${dealsCount})` : ''}`),
      mk('all', 'All'), ...menu.categories.map((c) => mk(c.id, c.name)));
  }
  function renderMenu() {
    const groups = menu.categories.filter((c) => activeCat === 'all' || c.id === activeCat).map((c) => {
      const items = menu.products.filter((p) => p.categoryId === c.id && (!vegOnly || p.isVeg));
      if (!items.length) return null;
      return el('section', {}, el('h2', {}, c.name), items.map(itemRow));
    }).filter(Boolean);
    menuBox.replaceChildren(...(groups.length ? groups : [el('div', { class: 'empty' }, el('span', { class: 'big-emoji' }, '🥟'), 'Nothing matches this filter.')]));
  }
  function itemRow(p) {
    const from = p.pricePaise + Math.min(0, ...p.variants.map((v) => v.priceDeltaPaise));
    const pre = p.variants.length > 1 ? 'from ' : '';
    return el('article', { class: `item ${p.available ? '' : 'soldout'}` },
      el('div', {},
        el('h3', {}, vegMark(p.isVeg), p.name),
        p.offerPct
          ? el('div', { class: 'price' }, pre, el('s', { class: 'muted' }, rupees(from)), ' ', el('strong', {}, rupees(offerPrice(p, from))), ' ',
              el('span', { class: 'pill ok' }, `${p.offerPct}% off${p.offerLabel ? ` · ${p.offerLabel}` : ''}`))
          : el('div', { class: 'price' }, `${pre}${rupees(from)}`),
        p.description ? el('p', { class: 'desc' }, p.description) : null),
      p.available
        ? el('button', { class: 'btn add', onclick: () => openItem(p), 'aria-label': `Add ${p.name}` }, 'Add +')
        : el('span', { class: 'pill neutral add' }, 'Sold out'));
  }

  // ── item sheet ──
  function openItem(p) {
    let variantId = p.variants[0]?.id ?? null;
    const addonIds = new Set();
    let qty = 1;
    const priceOut = el('span');
    const unit = () => offerPrice(p, p.pricePaise + (p.variants.find((v) => v.id === variantId)?.priceDeltaPaise ?? 0)) + p.addons.filter((a) => addonIds.has(a.id)).reduce((t, a) => t + a.pricePaise, 0);
    const refresh = () => { priceOut.textContent = rupees(unit() * qty); qtyOut.textContent = qty; };
    const qtyOut = el('output', {}, '1');
    const dlg = el('dialog', { class: 'sheet', 'aria-label': p.name }, el('div', { class: 'sheet-body' },
      el('div', { class: 'spread' }, el('h2', { class: 'row' }, vegMark(p.isVeg), p.name), el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => dlg.close() }, '×')),
      p.description ? el('p', { class: 'muted' }, p.description) : null,
      p.variants.length ? [el('h3', {}, 'Choose size'), el('div', { class: 'opts', role: 'radiogroup' }, p.variants.map((v, i) =>
        el('label', { class: 'opt' }, el('input', { type: 'radio', name: 'variant', checked: i === 0, onchange: () => { variantId = v.id; refresh(); } }),
          el('span', { class: 'grow' }, v.name), el('span', {}, rupees(offerPrice(p, p.pricePaise + v.priceDeltaPaise))))))] : null,
      p.addons.length ? [el('h3', {}, 'Add-ons'), el('div', { class: 'opts' }, p.addons.map((a) =>
        el('label', { class: 'opt' }, el('input', { type: 'checkbox', onchange: (e) => { e.target.checked ? addonIds.add(a.id) : addonIds.delete(a.id); refresh(); } }),
          el('span', { class: 'grow' }, a.name), el('span', {}, `+${rupees(a.pricePaise)}`))))] : null,
      el('div', { class: 'spread', style: 'margin:.6rem 0 1rem' }, el('strong', {}, 'Quantity'),
        el('div', { class: 'stepper' }, el('button', { class: 'icon-btn', 'aria-label': 'Decrease', onclick: () => { qty = Math.max(1, qty - 1); refresh(); } }, '−'), qtyOut,
          el('button', { class: 'icon-btn', 'aria-label': 'Increase', onclick: () => { qty = Math.min(20, qty + 1); refresh(); } }, '+'))),
      el('button', { class: 'btn primary big', onclick: () => {
        const key = [p.id, variantId, [...addonIds].sort().join(',')].join('|');
        const ex = cart.find((c) => c.key === key);
        if (ex) ex.qty = Math.min(50, ex.qty + qty);
        else cart.push({ key, productId: p.id, variantId, addonIds: [...addonIds], qty });
        saveCart(); dlg.close(); toast(`Added ${p.name}`);
      } }, 'Add to order · ', priceOut)));
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg); refresh(); dlg.showModal();
  }

  function lineInfo(c) {
    const p = menu.products.find((x) => x.id === c.productId);
    if (!p) return null;
    const v = p.variants.find((x) => x.id === c.variantId);
    const adds = p.addons.filter((a) => c.addonIds.includes(a.id));
    return { p, v, adds, unit: offerPrice(p, p.pricePaise + (v?.priceDeltaPaise ?? 0)) + adds.reduce((t, a) => t + a.pricePaise, 0) };
  }
  function renderCartBar() {
    cart = cart.filter((c) => lineInfo(c));
    const count = cart.reduce((t, c) => t + c.qty, 0);
    const est = cart.reduce((t, c) => t + lineInfo(c).unit * c.qty, 0);
    cartBar.classList.toggle('hidden', !count);
    cartBar.replaceChildren(el('button', { class: 'btn primary big', onclick: openCheckout },
      el('span', {}, `${count} item${count === 1 ? '' : 's'} · ${rupees(est)}`), el('span', {}, 'View order →')));
  }

  // ── checkout sheet ──
  async function openCheckout() {
    const saved = store.get('qp_customer', {});
    let mode = 'asap';
    let chosenSlot = null;
    let quote = null;
    let idemKey = uid();
    const body = el('div', { class: 'sheet-body' });
    const dlg = el('dialog', { class: 'sheet', 'aria-label': 'Your order' }, body);
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg); dlg.showModal();

    const linesBox = el('div');
    const totalsBox = el('div', { class: 'totals' }, el('div', { class: 'skeleton', style: 'min-height:60px' }));
    const slotBox = el('div', { class: 'stack' });
    const err = el('div', { role: 'alert' });
    const nameIn = el('input', { type: 'text', autocomplete: 'given-name', maxlength: 60, value: saved.name ?? '', required: true });
    const phoneIn = el('input', { type: 'tel', autocomplete: 'tel-national', inputmode: 'numeric', maxlength: 14, value: saved.phone ?? '', required: true, placeholder: '10-digit mobile' });
    const payBtn = el('button', { class: 'btn primary big', type: 'submit', disabled: true }, 'Pay');

    body.replaceChildren(
      el('div', { class: 'spread' }, el('h2', {}, walkin ? 'Order at the stall' : 'Your order'), el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => dlg.close() }, '×')),
      linesBox, totalsBox,
      el('h3', { style: 'margin-top:1rem' }, 'Pickup time'), slotBox,
      el('form', { class: 'stack', style: 'margin-top:1rem', onsubmit: (e) => { e.preventDefault(); submit(); } },
        el('label', { class: 'field' }, 'Your name', nameIn),
        el('label', { class: 'field' }, 'Mobile number', phoneIn),
        termsBox(info.terms, ` Your slot is held for ${info.holdMinutes} minutes while you pay.`),
        err, payBtn));

    function renderLines() {
      if (!cart.length) { dlg.close(); return; }
      linesBox.replaceChildren(...cart.map((c) => {
        const li = lineInfo(c);
        return el('div', { class: 'line' },
          el('div', {}, el('div', { class: 'row' }, vegMark(li.p.isVeg), el('strong', {}, li.p.name)),
            el('div', { class: 'sub' }, [li.v?.name, ...li.adds.map((a) => a.name)].filter(Boolean).join(' · ')),
            el('div', { class: 'stepper', style: 'margin-top:.3rem' },
              el('button', { class: 'icon-btn', 'aria-label': 'Decrease', onclick: () => { c.qty--; if (c.qty <= 0) cart = cart.filter((x) => x !== c); saveCart(); renderLines(); refreshQuote(); } }, '−'),
              el('output', {}, c.qty),
              el('button', { class: 'icon-btn', 'aria-label': 'Increase', onclick: () => { c.qty = Math.min(50, c.qty + 1); saveCart(); renderLines(); refreshQuote(); } }, '+'))),
          el('div', { class: 'right' }, rupees(li.unit * c.qty)));
      }));
    }

    let quoteSeq = 0;
    async function refreshQuote() {
      const seq = ++quoteSeq;
      payBtn.disabled = true;
      try {
        const q = await api('/orders/quote', { method: 'POST', body: { store: slug, items: cart.map(({ productId, variantId, addonIds, qty }) => ({ productId, variantId, addonIds, qty })) } });
        if (seq !== quoteSeq) return;
        quote = q;
        totalsBox.replaceChildren(...[
          el('div', { class: 'spread' }, el('span', {}, 'Items'), el('span', {}, rupees(q.subtotalPaise))),
          el('div', { class: 'spread' }, el('span', {}, 'Taxes'), el('span', {}, rupees(q.taxPaise))),
          q.feePaise ? el('div', { class: 'spread' }, el('span', {}, 'Convenience fee'), el('span', {}, rupees(q.feePaise))) : null,
          el('div', { class: 'spread grand' }, el('span', {}, 'Total to pay'), el('span', {}, rupees(q.totalPaise)))].filter(Boolean));
        payBtn.textContent = `Pay ${rupees(q.totalPaise)} securely`;
        err.replaceChildren();
        await refreshSlots();
      } catch (e) {
        if (seq !== quoteSeq) return;
        err.replaceChildren(el('div', { class: 'banner bad' }, e.message));
      }
    }

    async function refreshSlots() {
      let data;
      try { data = await api(`/stores/${slug}/slots?points=${quote.prepPoints}`); } catch (e) { slotBox.replaceChildren(el('div', { class: 'banner bad' }, e.message)); return; }
      const asap = data.asap;
      if (chosenSlot && !data.slots.find((s) => s.id === chosenSlot && s.fits)) chosenSlot = null;
      const asapText = asap ? `${dayFmt(asap.startsAt, TZ)}, ${windowFmt(asap.startsAt, asap.endsAt, TZ)}` : 'No slot available right now';
      const seg = walkin ? null : el('div', { class: 'seg', role: 'group', 'aria-label': 'Pickup choice' },
        el('button', { type: 'button', 'aria-pressed': String(mode === 'asap'), onclick: () => { mode = 'asap'; refreshSlots(); } }, 'As soon as possible'),
        el('button', { type: 'button', 'aria-pressed': String(mode === 'later'), onclick: () => { mode = 'later'; refreshSlots(); } }, 'Schedule'));
      const parts = [seg];
      if (mode === 'asap' || walkin) {
        parts.push(asap ? el('div', { class: 'banner info' }, '⏱', el('span', {}, 'Earliest pickup: ', el('strong', {}, asapText)))
          : el('div', { class: 'banner warn' }, `The kitchen can't make ${quote.prepPoints} plate${quote.prepPoints === 1 ? '' : 's'} in the next slots. Try fewer plates or schedule a later time.`));
      } else {
        const byDay = new Map();
        for (const s of data.slots) { const d = dayFmt(s.startsAt, TZ); byDay.set(d, [...(byDay.get(d) ?? []), s]); }
        for (const [day, list] of byDay) parts.push(el('strong', { class: 'small' }, day), el('div', { class: 'slot-grid' }, list.map((s) =>
          el('button', { type: 'button', class: 'slot', disabled: !s.fits, 'aria-pressed': String(chosenSlot === s.id),
            'aria-label': `${windowFmt(s.startsAt, s.endsAt, TZ)}${s.fits ? '' : ' (full)'}`,
            onclick: () => { chosenSlot = s.id; refreshSlots(); } },
            timeFmt(s.startsAt, TZ), el('small', {}, s.fits ? (s.load > 70 ? 'Filling fast' : 'Available') : 'Full')))));
        if (!data.slots.length) parts.push(el('div', { class: 'banner warn' }, 'No pickup slots are open in the booking window.'));
      }
      slotBox.replaceChildren(...parts.filter(Boolean));
      payBtn.disabled = !(info.acceptingOrders && ((mode === 'asap' || walkin) ? asap : chosenSlot));
    }

    async function submit() {
      payBtn.disabled = true;
      err.replaceChildren();
      store.set('qp_customer', { name: nameIn.value.trim(), phone: phoneIn.value.trim() });
      try {
        const order = await api('/orders', {
          method: 'POST', headers: { 'idempotency-key': idemKey },
          body: { store: slug, channel: walkin ? 'walkin_self' : 'online', slot: walkin || mode === 'asap' ? 'asap' : chosenSlot,
            customer: { name: nameIn.value, phone: phoneIn.value }, items: cart.map(({ productId, variantId, addonIds, qty }) => ({ productId, variantId, addonIds, qty })) },
        });
        rememberOrder(order.orderId, order.accessKey, slug, order.orderNumber);
        cart = []; saveCart();
        await startCheckout(order.orderId, order.accessKey, slug);
      } catch (e) {
        if (['slot_full', 'no_capacity', 'slot_too_soon', 'sold_out'].includes(e.code)) { idemKey = uid(); await refreshQuote(); }
        err.replaceChildren(el('div', { class: 'banner bad' }, e.message));
        payBtn.disabled = false;
      }
    }

    renderLines();
    await refreshQuote();
  }

  renderChips(); renderMenu(); renderCartBar();
}

// ═══════════════════ TERMS ═══════════════════
// Shown before every payment; the customer must tick the box (the form will not submit otherwise).
function termsBox(terms = [], extra = '') {
  return el('div', { class: 'terms' },
    el('strong', {}, 'Terms & conditions'),
    el('ul', {}, terms.map((t) => el('li', {}, t))),
    extra ? el('p', { class: 'small muted' }, extra.trim()) : null,
    el('label', { class: 'row terms-ok' }, el('input', { type: 'checkbox', required: true }), 'I have read and agree to these terms'));
}
function showTerms(terms = []) {
  const dlg = el('dialog', { class: 'sheet', 'aria-label': 'Terms and conditions' }, el('div', { class: 'sheet-body' },
    el('div', { class: 'spread' }, el('h2', {}, 'Terms & conditions'), el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => dlg.close() }, '×')),
    el('ol', { class: 'terms-list' }, terms.map((t) => el('li', {}, t))),
    el('button', { class: 'btn primary big', onclick: () => dlg.close() }, 'OK')));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
}

// ═══════════════════ PAYMENT ═══════════════════
async function startCheckout(orderId, key, slug) {
  const p = await api('/payments/create', { method: 'POST', body: { orderId }, headers: { 'x-order-key': key } });
  const c = p.checkout;
  if (c.gateway === 'mock') {
    if (c.checkoutUrl) { location.href = c.checkoutUrl; return; }
    await new Promise((resolve) => {
      const msg = el('p', { class: 'muted small', role: 'status' });
      const dlg = el('dialog', { class: 'sheet', 'aria-label': 'Test mode payment' });
      const pay = async (outcome) => {
        dlg.querySelectorAll('button').forEach((b) => (b.disabled = true));
        msg.textContent = 'Processing…';
        try {
          await api('/payments/mock-pay', { method: 'POST', body: { orderId, outcome }, headers: { 'x-order-key': key } });
          dlg.close();
          location.href = `/s/${slug}/o/${orderId}`;
          resolve();
        } catch (e) {
          msg.textContent = e.message;
          dlg.querySelectorAll('button').forEach((b) => (b.disabled = false));
        }
      };
      dlg.append(el('div', { class: 'sheet-body stack' },
        el('p', { class: 'eyebrow' }, 'TEST MODE · no real money'),
        el('h2', {}, `Pay ${rupees(c.amountPaise)}`),
        el('p', { class: 'muted small' }, 'Dummy Razorpay checkout for testing. Choose an outcome below.'),
        el('button', { class: 'btn primary big', type: 'button', onclick: () => pay('success') }, 'Pay successfully'),
        el('button', { class: 'btn ghost', type: 'button', onclick: () => pay('failure') }, 'Simulate failed payment'),
        msg));
      dlg.addEventListener('close', () => { dlg.remove(); resolve(); });
      document.body.append(dlg);
      dlg.showModal();
    });
    return;
  }
  if (c.gateway === 'razorpay') {
    if (!window.Razorpay) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'https://checkout.razorpay.com/v1/checkout.js'; s.onload = res; s.onerror = () => rej(new Error('Could not load the payment page. Check your connection.')); document.head.append(s); });
    const saved = store.get('qp_customer', {});
    const rzp = new window.Razorpay({
      key: c.keyId, order_id: c.gatewayOrderId, amount: c.amountPaise, currency: c.currency, name: c.name, description: 'QuickPick order',
      prefill: { name: saved.name, contact: saved.phone }, theme: { color: '#d9622b' },
      // The handler only navigates: confirmation comes from the server-verified webhook.
      handler: () => { location.href = `/s/${slug}/o/${orderId}`; },
      modal: { ondismiss: () => { location.href = `/s/${slug}/o/${orderId}`; } },
    });
    rzp.open();
  }
}

// Staff-generated payment QR for walk-ins lands here (/pay/:id#k=…)
async function payLinkPage(orderId) {
  const key = hashKey || orderKey(orderId);
  if (!key) return fail(new Error('This payment link is incomplete. Ask the cashier to show the QR again.'));
  history.replaceState(null, '', location.pathname); // drop the key from the address bar
  try {
    const o = await api(`/orders/${orderId}`, { headers: { 'x-order-key': key } });
    rememberOrder(orderId, key, o.store.slug, o.orderNumber);
    if (o.status !== 'pending_payment') { location.replace(`/s/${o.store.slug}/o/${orderId}`); return; }
    app.replaceChildren(el('div', { class: 'track' },
      el('p', { class: 'eyebrow' }, o.store.name), el('h1', {}, `Pay for order #${o.orderNumber}`),
      el('div', { class: 'card stack' }, o.items.map((i) => el('div', { class: 'spread' }, el('span', {}, `${i.qty} × ${i.name}${i.variant ? ` (${i.variant})` : ''}`), el('span', {}, rupees(i.lineTotalPaise)))),
        el('div', { class: 'divider' }), el('div', { class: 'spread' }, el('strong', {}, 'Total'), el('strong', {}, rupees(o.totalPaise)))),
      el('p', { class: 'muted' }, `Pickup ${windowFmt(o.pickupStart, o.pickupEnd, TZ)}`),
      el('button', { class: 'btn primary big', onclick: (e) => { e.target.disabled = true; startCheckout(orderId, key, o.store.slug).catch((err) => { toast(err.message, 'bad'); e.target.disabled = false; }); } }, `Pay ${rupees(o.totalPaise)}`)));
  } catch (e) { fail(e); }
}

// ═══════════════════ TRACKING ═══════════════════
async function trackPage(slug, orderId) {
  if (hashKey) { rememberOrder(orderId, hashKey, slug, '?'); history.replaceState(null, '', location.pathname); }
  const key = orderKey(orderId);
  if (!key) return fail(new Error('This order was placed on another device. Open the link from that phone, or show your order number at the counter.'));
  let o;
  let lastVerify = 0;
  let timer;
  const render = () => {
    const steps = [['confirmed', 'Paid & confirmed'], ['preparing', 'Being prepared'], ['ready', 'Ready at the counter'], ['collected', 'Collected']];
    const order = ['pending_payment', 'confirmed', 'preparing', 'ready', 'collected'];
    const idx = order.indexOf(o.status);
    const exception = ['payment_failed', 'expired', 'cancelled', 'no_show'].includes(o.status);
    const parts = [
      el('div', { class: 'spread' }, el('a', { href: `/s/${slug}`, class: 'small' }, `← ${o.store.name}`), statusPill(o.status)),
      el('div', { class: 'card' },
        el('p', { class: 'eyebrow' }, 'Order number'), el('div', { class: 'order-no' }, `#${o.orderNumber}`),
        el('p', { style: 'margin-top:.6rem' }, '🕒 Pickup ', el('strong', {}, `${dayFmt(o.pickupStart, TZ)}, ${windowFmt(o.pickupStart, o.pickupEnd, TZ)}`)),
        el('p', { class: 'muted small' }, `${o.store.branch} · please collect within ${o.graceMinutes} min after your window.`)),
    ];
    if (o.status === 'pending_payment') {
      const left = o.holdExpiresAt ? Math.max(0, new Date(o.holdExpiresAt).getTime() - Date.now()) : 0;
      parts.push(el('div', { class: 'card stack' },
        el('div', { class: 'banner warn' }, '⏳', el('span', {}, o.payment?.status === 'failed' ? 'Your last payment attempt failed. You can try again.' : 'Waiting for payment confirmation from the bank…')),
        o.holdExpiresAt ? el('p', {}, 'Slot held for ', el('span', { class: 'countdown', id: 'cd' }, fmtLeft(left))) : null,
        el('button', { class: 'btn primary big', onclick: (e) => { e.target.disabled = true; startCheckout(orderId, key, slug).catch((err) => { toast(err.message, 'bad'); e.target.disabled = false; }); } }, `Pay ${rupees(o.totalPaise)}`),
        el('button', { class: 'btn ghost', onclick: async () => {
          if (!confirm('Cancel this unpaid order?')) return;
          try { await api(`/orders/${orderId}/cancel`, { method: 'POST', headers: { 'x-order-key': key } }); load(); } catch (e) { toast(e.message, 'bad'); }
        } }, 'Cancel order')));
    }
    if (exception) {
      const msg = { payment_failed: 'Payment did not go through and the slot hold has ended. No money was taken for this order.', expired: 'The slot hold ended before payment completed.',
        cancelled: o.cancelReason?.startsWith('Rejected by the stall') ? `Sorry — the stall could not make this order (${o.cancelReason.replace(/^Rejected by the stall: /, '')}). Your money is being refunded.`
          : o.cancelReason?.startsWith('Cancelled by customer —') ? `You cancelled this order. ${o.cancelReason.replace(/^Cancelled by customer — /, '')}.` : 'This order was cancelled.',
        no_show: 'This order was not collected in time. As per the terms, it may be sold to another customer at a discount and the payment is not refunded. Please speak to the stall staff if you think this is a mistake.' }[o.status];
      parts.push(el('div', { class: 'banner bad' }, msg));
      if (o.refunds.length) parts.push(el('div', { class: 'banner info' }, `Refund of ${rupees(o.refunds.reduce((t, r) => t + r.amountPaise, 0))}: ${o.refunds.map((r) => r.status === 'processed' ? 'sent to your bank (3–7 working days to show)' : 'being processed').join(', ')}`));
      if (o.status !== 'no_show') parts.push(el('a', { class: 'btn primary big', href: `/s/${slug}` }, 'Order again'));
    }
    if (idx >= 1 && !exception) {
      parts.push(el('div', { class: 'card' }, el('ol', { class: 'steps' }, steps.map(([s, label], i) => {
        const state = idx >= i + 1 ? 'done' : idx === i ? 'now' : '';
        return el('li', { class: state }, el('span', { class: 'dot', 'aria-hidden': 'true' }, state === 'done' ? '✓' : i + 1), el('span', {}, label, state === 'now' ? el('span', { class: 'sr-only' }, ' (current)') : ''));
      }))));
    }
    if (o.pickup && ['confirmed', 'preparing', 'ready', 'no_show'].includes(o.status)) {
      parts.push(el('div', { class: 'card stack', style: 'text-align:center' },
        el('h2', {}, o.status === 'ready' ? '🛎 Your order is ready! Show this at the counter' : 'Show this at the counter'),
        el('div', { class: 'qr', html: o.pickup.qrSvg, role: 'img', 'aria-label': 'Pickup QR code' }),
        el('p', { class: 'muted small' }, 'Or tell the staff your order number and this one-time code:'),
        el('div', { class: 'otp', 'aria-label': `OTP ${o.pickup.otp.split('').join(' ')}` }, o.pickup.otp),
        el('p', { class: 'muted small' }, 'Works once. Don\'t share it before you reach the stall.')));
    }
    if (o.status === 'collected') parts.push(el('div', { class: 'banner ok' }, '✔ Collected. Enjoy your food!'));
    // Paid pre-order: cancel until the cutoff (partial refund), otherwise explain why not.
    if (o.cancel && !o.readyNowOffer) {
      const c = o.cancel;
      parts.push(el('div', { class: 'card stack cancel-box' },
        el('h3', {}, 'Cancel this pre-order'),
        c.allowed
          ? el('p', { class: 'small' }, `You can cancel until ${dayFmt(c.until, TZ)}, ${timeFmt(c.until, TZ)}. You get ${c.refundPct}% back (${rupees(c.refundPaise)}); ${rupees(c.chargePaise)} is kept as a cancellation charge.`)
          : el('p', { class: 'small muted' }, o.status === 'confirmed'
            ? `Online cancellation closed at ${dayFmt(c.until, TZ)}, ${timeFmt(c.until, TZ)} (${Math.round((new Date(o.pickupStart) - new Date(c.until)) / 3_600_000)} hours before pickup). Please contact the stall.`
            : 'The kitchen has started on this order, so it can no longer be cancelled.'),
        c.allowed ? el('button', { class: 'btn ghost danger', onclick: async (e) => {
          if (!confirm(`Cancel order #${o.orderNumber}?\n\nYou will get ${rupees(c.refundPaise)} back (${c.refundPct}%).\n${rupees(c.chargePaise)} is a cancellation charge and is not refunded.`)) return;
          e.target.disabled = true;
          try { const r = await api(`/orders/${orderId}/cancel`, { method: 'POST', headers: { 'x-order-key': key } }); toast(`Cancelled. ${rupees(r.refundPaise)} will be refunded.`, 'ok'); load(); }
          catch (x) { toast(x.message, 'bad'); e.target.disabled = false; load(); }
        } }, `Cancel order · get ${rupees(c.refundPaise)} back`) : null));
    }
    if (o.terms?.length && !['cancelled', 'expired', 'payment_failed'].includes(o.status))
      parts.push(el('button', { class: 'link-btn', onclick: () => showTerms(o.terms) }, 'Terms & conditions'));
    parts.push(el('div', { class: 'card' }, el('h3', {}, 'Items'),
      o.items.map((i) => el('div', { class: 'line' }, el('div', {}, el('div', { class: 'row' }, vegMark(i.isVeg), `${i.qty} × ${i.name}`), el('div', { class: 'sub' }, [i.variant, ...i.addons].filter(Boolean).join(' · '))), el('div', {}, rupees(i.lineTotalPaise)))),
      el('div', { class: 'totals' }, el('div', { class: 'spread' }, el('span', {}, 'Taxes'), el('span', {}, rupees(o.taxPaise))),
        el('div', { class: 'spread grand' }, el('span', {}, o.payment?.status === 'captured' || idx >= 1 ? 'Paid' : 'Total'), el('span', {}, rupees(o.totalPaise))))));
    app.replaceChildren(el('div', { class: 'track' }, parts));
  };
  const fmtLeft = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`;

  async function load() {
    try {
      o = await api(`/orders/${orderId}`, { headers: { 'x-order-key': key } });
      rememberOrder(orderId, key, slug, o.orderNumber);
      // Missed webhook? Ask the server to check with the gateway (it never trusts the browser).
      if (o.status === 'pending_payment' && o.payment && Date.now() - lastVerify > 8000) {
        lastVerify = Date.now();
        const v = await api('/payments/verify', { method: 'POST', body: { orderId }, headers: { 'x-order-key': key } }).catch(() => null);
        if (v && v.status !== o.status) o = await api(`/orders/${orderId}`, { headers: { 'x-order-key': key } });
      }
      render();
    } catch (e) { if (!o) fail(e); else toast(e.message, 'bad'); }
    clearTimeout(timer);
    if (!['collected', 'cancelled', 'expired', 'payment_failed'].includes(o?.status)) timer = setTimeout(load, o?.status === 'pending_payment' ? 3000 : 15000);
  }
  setInterval(() => { const cd = document.getElementById('cd'); if (cd && o?.holdExpiresAt) cd.textContent = fmtLeft(Math.max(0, new Date(o.holdExpiresAt) - Date.now())); }, 1000);
  await load();
  // Live updates are hints; we always refetch the authoritative order.
  connectSocket({ orderId, key }, { onEvent: () => load(), onStatus: (up) => { if (up) load(); } }).catch(() => {});
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
}
