// Service worker: caches the app shell for fast/offline loads (read-only).
// API calls are never cached — orders and payments always need the network (PDR §11).
const CACHE = 'qp-shell-v1';
const SHELL = ['/assets/shared/app.css', '/assets/shared/api.js', '/assets/customer/customer.css', '/assets/customer/customer.js', '/assets/icon.svg'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/socket.io/') || url.pathname.startsWith('/mock-gateway/')) return;
  // Network first, falling back to cache (keeps menus fresh when online).
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok && (url.pathname.startsWith('/assets/') || e.request.mode === 'navigate')) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
    }
    return res;
  }).catch(() => caches.match(e.request)));
});
