/* Service worker: app-shell caching for full offline use after the first
 * online load/install. Business data lives in IndexedDB, never here.
 *
 * Update strategy (AUD-10): network-first for the shell (HTML/JS/CSS/
 * manifest) with cache fallback, so a new release reaches the phone on the
 * next online open without manual cache-version bumps; offline, the last
 * cached shell is served. Icons are cache-first (they rarely change).
 * Bump CACHE_VERSION when the shell file list itself changes. */
var CACHE_VERSION = 'catalog-app-v1-shell-12';
var SHELL = [
  './',
  './index.html',
  './styles.css',
  './domain.js',
  './db.js',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './samples/p01.jpg',
  './samples/p02.jpg',
  './samples/p03.jpg',
  './samples/p04.jpg',
  './samples/p05.jpg',
  './samples/p06.jpg',
  './samples/p07.jpg',
  './samples/p08.jpg',
  './samples/p09.jpg',
  './samples/p10.jpg',
  './samples/p11.jpg',
  './samples/p12.jpg',
  './samples/p13.jpg',
  './samples/p14.jpg',
  './samples/p15.jpg',
  './samples/p16.jpg',
  './samples/p17.jpg',
  './samples/p18.jpg',
  './samples/p19.jpg',
  './samples/p20.jpg',
  './samples/cat-1.jpg',
  './samples/cat-2.jpg',
  './samples/cat-3.jpg',
  './samples/cat-4.jpg',
  './samples/cat-5.jpg',
  './samples/cat-6.jpg',
  './samples/cat-7.jpg'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(function (cache) {
        // Cache files individually: one missing file must not block install.
        return Promise.all(SHELL.map(function (url) {
          return cache.add(url).catch(function () { /* optional shell file */ });
        }));
      })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        return k === CACHE_VERSION ? null : caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isShellRequest(url) {
  return /\.(html|js|css|webmanifest)$/.test(url.pathname) ||
    url.pathname.endsWith('/');
}

self.addEventListener('fetch', function (event) {
  if (event.request.method !== 'GET') return;
  var url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (isShellRequest(url) || event.request.mode === 'navigate') {
    // Network-first: fresh shell when online, cached shell when offline.
    event.respondWith(
      fetch(event.request).then(function (resp) {
        if (resp && resp.ok) {
          var copy = resp.clone();
          caches.open(CACHE_VERSION).then(function (cache) {
            cache.put(event.request, copy);
          });
        }
        return resp;
      }).catch(function () {
        return caches.match(event.request, { ignoreSearch: true }).then(function (cached) {
          if (cached) return cached;
          if (event.request.mode === 'navigate') return caches.match('./index.html');
          throw new Error('offline');
        });
      })
    );
    return;
  }

  // Cache-first for icons and other static assets.
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then(function (cached) {
      if (cached) return cached;
      return fetch(event.request).then(function (resp) {
        if (resp && resp.ok) {
          var copy = resp.clone();
          caches.open(CACHE_VERSION).then(function (cache) {
            cache.put(event.request, copy);
          });
        }
        return resp;
      });
    })
  );
});
