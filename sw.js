// Keeps the page's own files on the device so it opens with no connection. It never touches trip data.
const CACHE = 'trip-tracker-2.0';
const FILES = ['./', 'index.html', 'engine.js', 'app.js', 'device.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('trip-tracker-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
// Answer from the saved copy at once, and refresh that copy in the background when there is a connection.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
