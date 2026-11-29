const cacheName = 'veltrix-public-offline-v1';
const offlinePage = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(cacheName).then((cache) => cache.add(offlinePage)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || request.mode !== 'navigate') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || /^\/(?:v1(?:\/|$)|health$|ready$|metrics$)/.test(url.pathname)) return;

  // Only the generic offline page is stored. Authenticated pages and API data go directly to the network.
  event.respondWith(fetch(request).catch(async () =>
    (await (await caches.open(cacheName)).match(offlinePage)) ?? Response.error()
  ));
});
