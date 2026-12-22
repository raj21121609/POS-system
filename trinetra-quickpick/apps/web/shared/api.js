// Shared browser helpers for all QuickPick apps (no framework, no build step).
// Supports both Supabase Edge Functions + Realtime (production) and legacy /api/v1 + Socket.IO (local dev).

function getPublicConfig() {
  return window.__QP_CONFIG__ ?? { API_BASE_URL: '', SUPABASE_URL: '', SUPABASE_ANON_KEY: '' };
}

function resolveApiUrl(path) {
  const cfg = getPublicConfig();
  if (!cfg.API_BASE_URL) return `/api/v1${path}`;
  const base = cfg.API_BASE_URL.replace(/\/$/, '');
  if (path.startsWith('/offers/')) return `${base}/orders${path}`;
  return `${base}${path}`;
}

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}

export async function api(path, { method = 'GET', body, headers = {}, token, tenant, signal } = {}) {
  const cfg = getPublicConfig();
  const h = { ...headers };
  if (cfg.SUPABASE_ANON_KEY && !h.apikey) h.apikey = cfg.SUPABASE_ANON_KEY;
  if (body !== undefined) h['content-type'] = 'application/json';
  if (token) h.authorization = `Bearer ${token}`;
  if (tenant) h['x-tenant-id'] = tenant;
  let res;
  try {
    res = await fetch(resolveApiUrl(path), { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new ApiError(0, 'offline', 'You appear to be offline. Check your connection and try again.');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? 'error', json?.error?.message ?? `Request failed (${res.status})`, json?.error?.details);
  return json;
}

export const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

export const timeFmt = (iso, tz = 'Asia/Kolkata') => new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: tz });
export const dayFmt = (iso, tz = 'Asia/Kolkata') => {
  const d = new Date(iso);
  const key = (x) => x.toLocaleDateString('en-CA', { timeZone: tz });
  const today = key(new Date());
  const tomorrow = key(new Date(Date.now() + 86400000));
  if (key(d) === today) return 'Today';
  if (key(d) === tomorrow) return 'Tomorrow';
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz });
};
export const windowFmt = (a, b, tz) => `${timeFmt(a, tz)} – ${timeFmt(b, tz)}`;
export const todayKey = (tz = 'Asia/Kolkata') => new Date().toLocaleDateString('en-CA', { timeZone: tz });

export function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'html') n.innerHTML = v; // only ever used with trusted, server-generated SVG
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(n.dataset, v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

export function toast(msg, kind = '') {
  let box = document.getElementById('toasts');
  if (!box) { box = el('div', { id: 'toasts', role: 'status', 'aria-live': 'polite' }); document.body.append(box); }
  const t = el('div', { class: `toast ${kind}` }, msg);
  box.append(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 6000 : 3500);
}

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

export const STATUS = {
  draft: ['neutral', '✎', 'Draft'],
  pending_payment: ['warn', '⏳', 'Awaiting payment'],
  confirmed: ['info', '✓', 'Paid · in queue'],
  preparing: ['warn', '🔥', 'Preparing'],
  ready: ['ok', '🛎', 'Ready for pickup'],
  collected: ['neutral', '✔', 'Collected'],
  payment_failed: ['bad', '✕', 'Payment failed'],
  expired: ['bad', '⌛', 'Expired (unpaid)'],
  cancelled: ['bad', '✕', 'Cancelled'],
  no_show: ['bad', '⚠', 'No-show'],
};
export function statusPill(s) {
  const [kind, icon, label] = STATUS[s] ?? ['neutral', '•', s];
  return el('span', { class: `pill ${kind}` }, el('span', { 'aria-hidden': 'true' }, icon), label);
}
export const vegMark = (isVeg) => el('span', { class: `vegmark ${isVeg ? '' : 'non'}`, role: 'img', 'aria-label': isVeg ? 'Vegetarian' : 'Non-vegetarian', title: isVeg ? 'Veg' : 'Non-veg' });

export const LOGO_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="#1b2230"/><path d="M6 17c3-6 17-6 20 0-3 5-17 5-20 0z" fill="#b07d1a"/><circle cx="16" cy="16.5" r="3.6" fill="#1b2230"/><circle cx="16" cy="16.5" r="1.6" fill="#f3e3bf"/></svg>`;

/**
 * Realtime client: uses Supabase Realtime private channels when SUPABASE_URL is configured,
 * with automatic reconnection and fallback polling; falls back to Socket.IO in legacy local dev.
 */
export async function connectSocket(auth, { onEvent, onStatus }) {
  const cfg = getPublicConfig();
  if (cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY) {
    const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
    const rtAuth = await api('/auth/realtime-token', {
      method: 'POST',
      token: auth?.token,
      headers: auth?.key ? { 'x-order-key': auth.key } : {},
      body: auth?.orderId ? { orderId: auth.orderId, key: auth.key } : {},
    });
    const sb = createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      realtime: { params: { eventsPerSecond: 10 } },
    });
    if (rtAuth.token) sb.realtime.setAuth(rtAuth.token);

    let pollTimer = null;
    const startFallbackPoll = () => {
      if (pollTimer) return;
      pollTimer = setInterval(() => onEvent?.({ type: 'poll.sync' }), 10_000);
    };
    const stopFallbackPoll = () => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    };

    const channel = sb.channel(rtAuth.channel, { config: { private: true } });
    channel
      .on('broadcast', { event: '*' }, (msg) => onEvent?.(msg.payload ?? msg))
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          stopFallbackPoll();
          onStatus?.(true);
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          onStatus?.(false);
          startFallbackPoll();
        }
      });

    return {
      close: () => { stopFallbackPoll(); sb.removeChannel(channel); },
      disconnect: () => { stopFallbackPoll(); sb.removeChannel(channel); },
    };
  }

  if (!window.io) {
    await new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = '/socket.io/socket.io.js';
      s.onload = res; s.onerror = rej;
      document.head.append(s);
    });
  }
  const sock = window.io({ auth, transports: ['websocket', 'polling'] });
  sock.on('connect', () => onStatus?.(true));
  sock.on('disconnect', () => onStatus?.(false));
  sock.on('connect_error', () => onStatus?.(false));
  sock.on('event', (e) => onEvent?.(e));
  return sock;
}

/** Staff session helpers (token in sessionStorage — cleared when the tab closes). */
export const session = {
  get: () => { try { return JSON.parse(sessionStorage.getItem('qp_staff') ?? localStorage.getItem('qp_staff_device') ?? 'null'); } catch { return null; } },
  set: (v, rememberDevice) => {
    sessionStorage.setItem('qp_staff', JSON.stringify(v));
    if (rememberDevice) localStorage.setItem('qp_staff_device', JSON.stringify(v)); else localStorage.removeItem('qp_staff_device');
  },
  clear: () => { sessionStorage.removeItem('qp_staff'); localStorage.removeItem('qp_staff_device'); },
};

export function loginScreen(root, { title, subtitle, allowRemember = true, onDone }) {
  const msg = el('p', { class: 'small', role: 'alert', style: 'color:var(--bad);min-height:1.2em' });
  const phone = el('input', { type: 'tel', name: 'phone', autocomplete: 'username', inputmode: 'numeric', required: true, placeholder: '10-digit mobile' });
  const pw = el('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
  const remember = el('input', { type: 'checkbox' });
  const form = el('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    msg.textContent = '';
    const btn = form.querySelector('button'); btn.disabled = true;
    try {
      const r = await api('/auth/login', { method: 'POST', body: { phone: phone.value, password: pw.value } });
      session.set({ token: r.token, name: r.user.name }, remember.checked);
      onDone();
    } catch (err) { msg.textContent = err.message; }
    finally { btn.disabled = false; }
  } },
    el('label', { class: 'field' }, 'Mobile number', phone),
    el('label', { class: 'field' }, 'Password', pw),
    allowRemember ? el('label', { class: 'row small' }, remember, 'Keep this device signed in') : null,
    msg,
    el('button', { class: 'btn primary big', type: 'submit' }, 'Sign in'));
  root.replaceChildren(el('div', { class: 'login-wrap' }, el('div', { class: 'card stack' },
    el('div', { class: 'logo', html: `${LOGO_SVG}<span>TRINETRA QuickPick</span>` }),
    el('h1', {}, title), el('p', { class: 'muted' }, subtitle), form)));
  phone.focus();
}
