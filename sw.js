const cacheName = 'limud-hagemara-v11';
const previousCurriculumCache = 'limud-hagemara-v10';
const invalidatedContent = new Set(['aramaic', 'eilu_metzios', 'eizehu_neshech', 'habayit', 'hamafkid', 'hamekabel', 'hashoel', 'hasocher_hapoalim', 'hazahav', 'shnayim_ochazin', 'sochrim_poalim']
  .map(id => `content/${id}.json`));
const scope = new URL(self.registration.scope);
const shell = [
  'index.html', 'app.mjs', 'styles.css', 'content/catalog.mjs', 'cloud-sync.mjs', 'study-tools.mjs',
  'manifest.json', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  'fonts/noto-rashi-hebrew.woff2'
].map(path => new URL(path, scope).href);
const entry = shell[0];

function contentURL(value) {
  const url = new URL(value, scope);
  return url.origin === scope.origin && url.href.startsWith(scope.href) &&
    /^content\/[a-z_]+\.json$/.test(url.href.slice(scope.href.length));
}

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache =>
    cache.addAll(shell.map(url => new Request(url, {cache: 'reload'})))
  ).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    if (keys.includes(previousCurriculumCache)) {
      const previous = await caches.open(previousCurriculumCache);
      const current = await caches.open(cacheName);
      for (const request of await previous.keys()) {
        if (!contentURL(request.url)) continue;
        if (invalidatedContent.has(request.url.slice(scope.href.length))) continue;
        const response = await previous.match(request);
        if (response && !(await current.match(request))) await current.put(request, response);
        await previous.delete(request);
      }
    }
    await Promise.all(keys.filter(key => key.startsWith('limud-hagemara-') && key !== cacheName)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function fetchAndCache(cache, request) {
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') await cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', event => {
  const {request} = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (request.mode === 'navigate' && (url.pathname === scope.pathname || url.pathname === new URL(entry).pathname)) {
    event.respondWith(caches.open(cacheName).then(cache => cache.match(entry)).then(response => response || fetch(request)));
  } else if (shell.includes(request.url) || contentURL(request.url)) {
    event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(request)) || fetchAndCache(cache, request)));
  }
});

self.addEventListener('message', event => {
  const port = event.ports[0], data = event.data;
  if (!port || !data || !['CHECK_CURRICULUM', 'CACHE_CURRICULUM'].includes(data.type) || !Array.isArray(data.paths)) return;
  event.waitUntil((async () => {
    try {
      const urls = [...new Set(data.paths.filter(path => typeof path === 'string' && contentURL(path)))].map(path => new URL(path, scope).href);
      const cache = await caches.open(cacheName);
      let count = 0;
      for (const url of urls) {
        if (await cache.match(url)) count++;
        else if (data.type === 'CACHE_CURRICULUM') {
          const response = await fetchAndCache(cache, new Request(url));
          if (!response.ok) throw new Error('Content unavailable');
          count++;
          port.postMessage({count, total: urls.length});
        }
      }
      port.postMessage({count, total: urls.length, done: true});
    } catch {
      port.postMessage({error: true, done: true});
    }
  })());
});
