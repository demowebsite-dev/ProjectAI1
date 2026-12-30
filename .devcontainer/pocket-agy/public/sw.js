const CACHE_NAME = 'pocket-agy-cs-v1';
const ASSETS = [
  '/', '/index.html', '/styles.css', '/app.js', '/manifest.json',
  '/vendor/xterm.js', '/vendor/xterm.css', '/vendor/addon-fit.js',
  '/vendor/marked.umd.js', '/vendor/purify.min.js', '/vendor/highlight.min.js',
  '/vendor/github-dark.min.css',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(ASSETS)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  if (e.request.url.includes('/api/') || e.request.url.includes('/ws/') || e.request.url.includes('api.github.com')) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
