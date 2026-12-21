/* Aculife-IB Portal – service worker. Makes the portal installable as an app.
   Always uses the live portal (network first); never stores data or API answers. */
const CACHE = 'aculife-ib-v1';
const SHELL = ['/', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const req = e.request; const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return; // live only
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then(r => { const c = r.clone(); caches.open(CACHE).then(x => x.put('/', c)); return r; })
      .catch(() => caches.match('/').then(r => r || new Response('<h3 style="font-family:sans-serif">Aculife-IB: no internet connection. Please reconnect and try again.</h3>', { headers: { 'Content-Type': 'text/html' } }))));
    return;
  }
  if (SHELL.includes(url.pathname)) e.respondWith(caches.match(req).then(r => r || fetch(req)));
});

/* Phone reminders: show the notification the portal sends; tapping it opens the right page of the portal. */
self.addEventListener('push', e => {
  let m = {}; try { m = e.data ? e.data.json() : {}; } catch (x) { m = { title: 'Aculife-IB', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(m.title || 'Aculife-IB', {
    body: m.body || '', icon: '/icon-192.png', badge: '/icon-192.png', tag: m.tag || undefined, renotify: !!m.tag,
    data: { url: m.url || '/#home' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/#home', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if (new URL(c.url).origin === self.location.origin && 'focus' in c) { c.navigate ? c.navigate(url).catch(() => {}) : null; return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
