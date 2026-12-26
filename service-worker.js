const CACHE_NAME = 'gakumas-private-cloud-shell-v1';
const CORE_SHELL = [
  './gakumas-player.html',
  './sandbox-home.html',
  './sandbox-free.html',
  './manifest.webmanifest',
  './gakumas-gakuen.css',
  './gakumas-gakuen-player.css',
  './gakumas-opening.css',
  './beat-player.css',
  './sandbox-home.css',
  './sandbox/sandbox-start.css',
  './sandbox/sandbox-free-layout.css',
  './assets/pwa/icon-192.png',
  './assets/pwa/icon-512.png',
];

function isShellAsset(pathname) {
  if (pathname.startsWith('/api/') || pathname.startsWith('/data/') || pathname.startsWith('/library/file/')) return false;
  if (pathname.startsWith('/assets/') && !pathname.startsWith('/assets/pwa/')) return false;
  return /\.(?:html|js|mjs|css|woff2?|ttf|otf|png|jpe?g|svg|webp|ico)$/i.test(pathname)
    || pathname === '/manifest.webmanifest';
}

async function networkFirst(request, fallbackUrl = '') {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response && response.ok) await cache.put(request, response.clone());
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    if (fallbackUrl) {
      const fallback = await cache.match(fallbackUrl);
      if (fallback) return fallback;
    }
    throw new Error('offline and not cached');
  }
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.allSettled(CORE_SHELL.map(url => cache.add(new Request(url, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name !== CACHE_NAME).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!isShellAsset(url.pathname)) return;
  if (request.mode === 'navigate') {
    const offlinePage = url.pathname.endsWith('/sandbox-home.html')
      ? './sandbox-home.html'
      : url.pathname.endsWith('/sandbox-free.html')
        ? './sandbox-free.html'
        : './gakumas-player.html';
    event.respondWith(networkFirst(request, offlinePage));
    return;
  }
  event.respondWith(networkFirst(request));
});
