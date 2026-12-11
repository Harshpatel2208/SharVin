const CACHE = 'sharvin-shell-v2';
const INDEX = '/index.html';
const isBuildAsset = (path) => /^\/assets\/[\w.-]+-[\w-]{6,}\.[\w]+$/.test(path);
const isPrivatePath = (path) => /^\/(api|socket\.io)(?:\/|$)/i.test(path);

async function saveShell(response) {
  if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) return;
  const html = await response.clone().text();
  const assets = [...new Set([...html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)]
    .map((match) => match[1]).filter(isBuildAsset))];
  if (!assets.length) return;
  const cache = await caches.open(CACHE);
  const missing = [];
  for (const path of assets) if (!await cache.match(path)) missing.push(path);
  if (missing.length) await cache.addAll(missing);
  await cache.put(INDEX, response);
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    await saveShell(await fetch(INDEX, { cache: 'reload' }));
    const cache = await caches.open(CACHE);
    await cache.add('/logo_icon.png').catch(() => {});
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith('sharvin-shell-') && key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || isPrivatePath(url.pathname)) return;
  if (url.pathname === '/downloads/sharvin-android.apk') return;
  if (request.mode === 'navigate') {
    const online = fetch(request);
    event.waitUntil(online.then((response) => saveShell(response.clone())).catch(() => {}));
    event.respondWith(online.catch(async () => (await caches.open(CACHE)).match(INDEX)
      .then((response) => response ?? new Response('SharVin needs an internet connection for the first visit.', {
        status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }))));
    return;
  }
  if (isBuildAsset(url.pathname) || url.pathname === '/logo_icon.png') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const saved = await cache.match(request);
      if (saved) return saved;
      const response = await fetch(request);
      if (response.ok && !response.headers.get('content-type')?.includes('text/html')) await cache.put(request, response.clone()).catch(() => {});
      return response;
    })());
  }
});

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'CACHE_VISITED_SHELL' || !Array.isArray(event.data.paths) || !event.ports[0]) return;
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const paths = [...new Set(event.data.paths.slice(0, 128))]
      .filter((path) => typeof path === 'string' && isBuildAsset(path));
    await Promise.allSettled(paths.map(async (path) => {
      if (await cache.match(path)) return;
      const response = await fetch(path);
      if (response.ok && !response.headers.get('content-type')?.includes('text/html')) await cache.put(path, response);
    }));
  })().finally(() => event.ports[0].postMessage(true)));
});
